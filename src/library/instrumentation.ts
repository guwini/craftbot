import { parse } from 'acorn';

export interface ExtractedFunction {
  index: number;
  id: string;
  name: string;
  moduleId: string;
  node: any;
  startLine: number;
  endLine: number;
  source: string;
}

/**
 * Extract every function-like node with a stable name and coverage id.
 * Naming order and hints are shared by coverage, instrumentation and removal
 * checks: FunctionDeclaration/VariableDeclarator/Method key/Export default.
 */
export function extractFunctionsFromAst(ast: any, source: string, moduleId: string): ExtractedFunction[] {
  const out: ExtractedFunction[] = [];
  let anonymous = 0;

  function visit(node: any, hint: string | null): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, null);
      return;
    }
    if (typeof node.type !== 'string') return;
    let childHint: string | null = null;
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      const name = String(node.id?.name ?? hint ?? `anonymous_${anonymous++}`);
      const index = out.length;
      out.push({
        index,
        id: `${moduleId}#${index}`,
        name,
        moduleId,
        node,
        startLine: node.loc?.start?.line ?? 1,
        endLine: node.loc?.end?.line ?? 1,
        source: source.slice(node.start, node.end),
      });
    } else if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier') {
      childHint = node.id.name;
    } else if ((node.type === 'Property' || node.type === 'MethodDefinition') && node.key) {
      childHint = node.key.name ?? node.key.value ?? null;
    } else if (node.type === 'ExportDefaultDeclaration') {
      childHint = 'default';
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'type') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const child of value) visit(child, null);
      } else if (value && typeof value === 'object' && typeof value.type === 'string') {
        visit(value, childHint);
      }
    }
  }

  visit(ast, null);
  return out;
}

export function extractFunctions(source: string, moduleId: string): ExtractedFunction[] {
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  return extractFunctionsFromAst(ast, source, moduleId);
}

/**
 * Lightweight AST instrumentation: inserts `__cov(id)` at the start of every
 * function body. Expression-bodied arrows become `(__cov(id), expr)`. Only
 * zero-length insertions are used, so nested functions instrument cleanly.
 * The sandbox injects `__cov` into the isolated context and returns the set
 * of called ids as function-level coverage.
 */
export function instrumentSource(source: string, moduleId: string): { code: string; functions: ExtractedFunction[]; coverageIds: string[] } {
  const functions = extractFunctions(source, moduleId);
  const inserts: Array<{ pos: number; text: string; seq: number }> = [];
  let seq = 0;
  for (const fn of functions) {
    const body = fn.node.body;
    if (!body) continue;
    if (body.type === 'BlockStatement') {
      inserts.push({ pos: body.start + 1, text: `__cov(${JSON.stringify(fn.id)});`, seq: seq++ });
    } else {
      inserts.push({ pos: body.start, text: `(__cov(${JSON.stringify(fn.id)}), `, seq: seq++ });
      inserts.push({ pos: body.end, text: ')', seq: seq++ });
    }
  }
  inserts.sort((a, b) => b.pos - a.pos || b.seq - a.seq);
  let code = source;
  for (const insert of inserts) {
    code = code.slice(0, insert.pos) + insert.text + code.slice(insert.pos);
  }
  return { code, functions, coverageIds: functions.map((f) => f.id) };
}

/** Functions removed between old and new source, matched by name (stable across id shifts). */
export function removedFunctionNames(oldSource: string, newSource: string, moduleId: string): string[] {
  const oldFns = extractFunctions(oldSource, moduleId);
  const newNames = new Set(extractFunctions(newSource, moduleId).map((f) => f.name));
  return oldFns.filter((f) => !newNames.has(f.name)).map((f) => f.name);
}

/** Map coverage ids to readable function names for the current source. */
export function functionCoverageMap(source: string, moduleId: string): Array<{ id: string; name: string; start_line: number }> {
  return extractFunctions(source, moduleId).map((f) => ({ id: f.id, name: f.name, start_line: f.startLine }));
}
