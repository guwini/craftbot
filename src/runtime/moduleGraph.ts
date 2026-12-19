import fsp from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'acorn';
import { instrumentSource, type ExtractedFunction } from '../library/instrumentation.js';
import { resolveAlias, type AliasMap } from '../library/aliases.js';

export interface ModuleGraphOptions {
  libraryDir: string;
  builtinDir: string;
  /** Roots to load, as logical ids: library/skills/x.js, library/tests/x.test.js, builtin/... */
  entries: string[];
  /** Draft overlays keyed by logical id (for example library/skills/x.js). */
  overrides?: Map<string, string>;
  aliases?: AliasMap;
  now?: Date;
}

export interface ModuleGraphResult {
  modules: Record<string, string>;
  resolutions: Record<string, string>;
  functions: Array<{ module: string; id: string; name: string; start_line: number }>;
}

/** Logical ids are fixed by the server; agent input never reaches a file path. */
export function isAllowedLogicalId(id: string): boolean {
  return /^(builtin|library)\/(lib|skills|tests)\/[a-z][a-z0-9_-]{0,49}(\.test)?\.js$/.test(id);
}

function staticImports(source: string, id: string): string[] {
  let ast: any;
  try {
    ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  } catch (error) {
    throw new Error(`Syntax error in ${id}: ${(error as Error).message}`);
  }
  const specs: string[] = [];
  for (const node of ast.body ?? []) {
    if ((node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.source?.value) {
      specs.push(String(node.source.value));
    }
  }
  return specs;
}

/**
 * Load a skill/test module graph, following static imports. Resolution order
 * is builtin/ first, then library/. Imported renamed skills follow active
 * aliases. Every module is instrumented for function coverage.
 */
export async function buildModuleGraph(options: ModuleGraphOptions): Promise<ModuleGraphResult> {
  const overrides = options.overrides ?? new Map<string, string>();
  const aliases = options.aliases ?? {};
  const now = options.now ?? new Date();
  const modules: Record<string, string> = {};
  const resolutions: Record<string, string> = {};
  const functions: ModuleGraphResult['functions'] = [];
  const loading = new Set<string>();

  async function readLogical(id: string): Promise<string | null> {
    if (!isAllowedLogicalId(id)) throw new Error(`Invalid module id: ${id}`);
    if (overrides.has(id)) return overrides.get(id) as string;
    if (id.startsWith('builtin/')) {
      const file = path.join(options.builtinDir, id.slice('builtin/'.length));
      try {
        return await fsp.readFile(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    }
    const file = path.join(options.libraryDir, id.slice('library/'.length));
    try {
      return await fsp.readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async function existsLogical(id: string): Promise<boolean> {
    return (await readLogical(id)) !== null;
  }

  async function resolveImport(specifier: string, importer: string): Promise<string> {
    if (!/^(lib|skills)\/[a-z][a-z0-9_-]{0,49}\.js$/.test(specifier)) {
      throw new Error(`Import not allowed: "${specifier}" in ${importer}`);
    }
    const builtinId = `builtin/${specifier}`;
    if (await existsLogical(builtinId)) {
      resolutions[specifier] = builtinId;
      return builtinId;
    }
    const libraryId = `library/${specifier}`;
    if (await existsLogical(libraryId)) {
      resolutions[specifier] = libraryId;
      return libraryId;
    }
    if (specifier.startsWith('skills/')) {
      const slug = specifier.slice('skills/'.length, -'.js'.length);
      const alias = resolveAlias(aliases, slug, now);
      if (!alias.expired && !alias.cycle && alias.resolved !== slug) {
        const targetId = `library/skills/${alias.resolved}.js`;
        if (await existsLogical(targetId)) {
          resolutions[specifier] = targetId;
          return targetId;
        }
      }
    }
    throw new Error(`module_not_found: ${specifier} (imported by ${importer})`);
  }

  async function load(id: string): Promise<void> {
    if (Object.prototype.hasOwnProperty.call(modules, id)) return;
    if (loading.has(id)) return; // static import cycle is allowed by ESM linking
    loading.add(id);
    const source = await readLogical(id);
    if (source === null) throw new Error(`module_not_found: ${id}`);
    const specs = staticImports(source, id);
    for (const spec of specs) {
      const target = await resolveImport(spec, id);
      await load(target);
    }
    const instrumented = instrumentSource(source, id);
    modules[id] = instrumented.code;
    for (const fn of instrumented.functions as ExtractedFunction[]) {
      functions.push({ module: id, id: fn.id, name: fn.name, start_line: fn.startLine });
    }
    loading.delete(id);
  }

  for (const entry of options.entries) {
    await load(entry);
  }
  return { modules, resolutions, functions };
}
