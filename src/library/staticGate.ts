import { parse } from 'acorn';
import { API_LOCAL_PROPERTIES, API_METHOD_SET, MEMORY_METHODS } from '../runtime/apiSurface.js';
import { parseLibDoc, parseSkillDoc, parseTestTarget } from './skillDocs.js';

export type ArtifactKind = 'skill' | 'lib' | 'test';

export interface GateIssue {
  code: string;
  message: string;
  line?: number;
}

export interface GateResult {
  ok: boolean;
  issues: GateIssue[];
  imports: string[];
  /** Names of default/named functions found at any depth, for coverage and removal checks. */
  functions: string[];
}

export const SKILL_NAME_PATTERN = /^[a-z][a-z0-9_-]{1,39}$/;

const BANNED_IDENTIFIERS = new Set([
  'require', 'process', 'global', 'globalThis', 'Function', 'eval', 'WebAssembly', 'Buffer', 'module', 'exports',
  '__dirname', '__filename', 'fetch', 'XMLHttpRequest', 'WebSocket', 'setTimeout', 'setInterval', 'setImmediate',
  'queueMicrotask', 'Deno', 'Bun', 'importScripts', 'SharedArrayBuffer', 'Atomics', 'Proxy', 'Reflect', 'console',
  'bot', '_client', 'fs', 'http', 'https', 'net', 'tls', 'dgram', 'dns', 'os', 'path', 'crypto', 'child_process',
  'worker_threads', 'cluster', 'vm', 'inspector', 'minimist', 'yargs',
  '__hostBridge', '__cov', '__getCoverage', '__setInterrupt', '__parseJson', '__craftbotApi', '__craftbotExpect',
  '__methodNames', '__makeRun', '__makeTestArgs',
]);

const BANNED_PROPERTIES = new Set([
  'constructor', '__proto__', 'prototype', '__defineGetter__', '__defineSetter__', 'mainModule', 'binding',
  '_linkedBinding', 'dlopen', 'spawn', 'exec', 'execSync', 'spawnSync', 'fork', 'chmod', 'kill', 'exit', '_client', 'bot',
  '__hostBridge', '__cov', '__getCoverage', '__setInterrupt', '__parseJson', '__craftbotApi', '__craftbotExpect',
  '__methodNames', '__makeRun', '__makeTestArgs',
]);

const IMPORT_SPECIFIER = /^(lib|skills)\/[a-z][a-z0-9_-]{0,49}\.js$/;

function lineOf(node: { loc?: { start?: { line?: number } } }): number | undefined {
  return node.loc?.start?.line;
}

/** Collect names of functions for coverage. Mirrors instrumentation naming. */
export function collectFunctionNames(source: string): string[] {
  let ast: any;
  try {
    ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  } catch {
    return [];
  }
  const names: string[] = [];
  let anon = 0;
  function visit(node: any, hint: string | null): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, null);
      return;
    }
    if (typeof node.type !== 'string') return;
    let childHint: string | null = null;
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      const name = node.id?.name ?? hint ?? `anonymous_${anon++}`;
      names.push(name);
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
  const startHint = ast.body?.length === 1 && ast.body[0].type === 'ExportDefaultDeclaration' ? 'default' : null;
  // Top-level default export hint is passed directly; other top-level nodes use their own names.
  if (startHint) visit(ast.body[0], 'default');
  for (const node of ast.body ?? []) {
    if (startHint && node === ast.body[0]) continue;
    visit(node, null);
  }
  return names;
}

/**
 * Static gate for agent-authored library code: syntax, lint-like checks,
 * doc header, import allowlist, dangerous globals, dynamic import/eval, raw
 * bot access, and the Player API method allowlist.
 */
export function runStaticGate(source: string, options: { kind: ArtifactKind; name: string }): GateResult {
  const issues: GateIssue[] = [];
  const imports: string[] = [];
  const add = (code: string, message: string, line?: number): void => {
    issues.push({ code, message, ...(line !== undefined ? { line } : {}) });
  };
  if (!SKILL_NAME_PATTERN.test(options.name)) {
    add('invalid_name', 'Name must match ^[a-z][a-z0-9_-]{1,39}$');
  }
  if (source.length > 200_000) add('too_large', 'Source file is larger than 200 KB');
  if (source.includes('\0')) add('invalid_source', 'Source contains a NUL byte');

  let ast: any;
  try {
    ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  } catch (error) {
    const e = error as Error & { loc?: { line?: number } };
    add('parse_error', `Syntax error: ${e.message}`, e.loc?.line);
    return { ok: false, issues, imports, functions: [] };
  }

  // Doc header checks.
  if (options.kind === 'skill') {
    const doc = parseSkillDoc(source, options.name);
    for (const msg of doc.errors) add('doc_header', msg, 1);
  } else if (options.kind === 'lib') {
    const doc = parseLibDoc(source, options.name);
    for (const msg of doc.errors) add('doc_header', msg, 1);
  } else {
    const testDoc = parseTestTarget(source, options.name);
    for (const msg of testDoc.errors) add('doc_header', msg, 1);
  }

  // Top-level shape.
  const body: any[] = ast.body ?? [];
  const defaultExport = body.find((n) => n.type === 'ExportDefaultDeclaration');
  if (!defaultExport) {
    add('missing_default_export', 'File must have an async default export.');
  } else {
    const d = defaultExport.declaration;
    const isAsyncFn = (d?.type === 'FunctionDeclaration' || d?.type === 'FunctionExpression' || d?.type === 'ArrowFunctionExpression') && d.async === true;
    if (!isAsyncFn) add('invalid_default_export', 'Default export must be an async function.', lineOf(defaultExport));
    if (options.kind === 'skill' && isAsyncFn && (d.params?.length ?? 0) < 2) {
      add('invalid_signature', 'Skill signature must be `export default async function(api, params)`.', lineOf(defaultExport));
    }
    if (options.kind === 'test' && isAsyncFn && (d.params?.length ?? 0) < 1) {
      add('invalid_signature', 'Test signature must be `export default async function({ api, expect, run })`.', lineOf(defaultExport));
    }
  }
  const hasAnyExport = body.some((n) => n.type === 'ExportDefaultDeclaration' || n.type === 'ExportNamedDeclaration');
  if (options.kind === 'lib' && !hasAnyExport) {
    add('no_exports', 'Lib modules must export at least one named or default function.');
  }

  const allowedApiProps = new Set<string>([...API_METHOD_SET, ...API_LOCAL_PROPERTIES, ...(options.kind === 'test' ? ['mock'] : [])]);

  function isApiIdentifier(node: any): boolean {
    return node?.type === 'Identifier' && node.name === 'api';
  }

  function checkApiMember(node: any): void {
    const prop = node.property;
    const line = lineOf(node);
    if (!isApiIdentifier(node.object)) {
      // api.memory.<method>
      const obj = node.object;
      if (obj?.type === 'MemberExpression' && isApiIdentifier(obj.object) && !obj.computed && obj.property?.name === 'memory') {
        if (node.computed || prop?.type !== 'Identifier') {
          add('api_allowlist', 'api.memory must use a dot property name from the allowlist.', line);
          return;
        }
        if (!MEMORY_METHODS.has(prop.name)) {
          add('api_allowlist', `api.memory.${prop.name} is not in the Player API allowlist.`, line);
        }
      }
      return;
    }
    if (node.computed || prop?.type !== 'Identifier') {
      add('api_allowlist', 'Computed property access on api is not allowed.', line);
      return;
    }
    const name = prop.name as string;
    if (!allowedApiProps.has(name)) {
      add('api_allowlist', `api.${name} is not in the Player API allowlist. Raw bot/client access is forbidden.`, line);
      return;
    }
    if (name === 'result') {
      // Checked at the next member expression.
      return;
    }
    if (name === 'memory') return;
  }

  function checkApiChain(node: any): void {
    const prop = node.property;
    const line = lineOf(node);
    const obj = node.object;
    if (obj?.type === 'MemberExpression' && isApiIdentifier(obj.object) && !obj.computed && obj.property?.name === 'result') {
      const target = node.computed ? null : prop?.type === 'Identifier' ? prop.name : null;
      if (target !== 'ok' && target !== 'fail') add('api_allowlist', 'api.result only exposes ok() and fail().', line);
    }
    if (obj?.type === 'MemberExpression' && isApiIdentifier(obj.object) && !obj.computed && obj.property?.name === 'guard') {
      if (node.computed || prop?.name !== 'check') add('api_allowlist', 'api.guard only exposes check().', line);
    }
  }

  function visit(node: any, parent: any): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, parent);
      return;
    }
    if (typeof node.type !== 'string') return;
    const line = lineOf(node);

    switch (node.type) {
      case 'Identifier': {
        if (BANNED_IDENTIFIERS.has(node.name)) {
          // Allow object literal property keys and non-computed member properties.
          const isPropKey = parent?.type === 'Property' && parent.key === node && !parent.computed;
          const isMemberProp = parent?.type === 'MemberExpression' && parent.property === node && !parent.computed;
          if (!isPropKey && !isMemberProp) {
            add('banned_identifier', `"${node.name}" is not allowed in sandboxed library code.`, line);
          }
        }
        break;
      }
      case 'ImportDeclaration': {
        if (options.kind === 'test') add('test_import_forbidden', 'Tests get `run` and helpers by injection and cannot import modules.', line);
        const spec = String(node.source?.value ?? '');
        if (!IMPORT_SPECIFIER.test(spec)) {
          add('import_not_allowed', `Import "${spec}" is not allowed. Use "lib/<name>.js" or "skills/<name>.js"; builtin modules resolve first.`, line);
        } else {
          imports.push(spec);
        }
        break;
      }
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration': {
        if (node.source) {
          const spec = String(node.source.value ?? '');
          if (options.kind === 'test') add('test_import_forbidden', 'Tests cannot re-export modules.', line);
          else if (!IMPORT_SPECIFIER.test(spec)) add('import_not_allowed', `Export source "${spec}" is not allowed.`, line);
          else imports.push(spec);
        }
        break;
      }
      case 'ImportExpression':
        add('dynamic_import_forbidden', 'Dynamic import() is not allowed.', line);
        break;
      case 'MetaProperty':
        add('import_meta_forbidden', 'import.meta is not allowed.', line);
        break;
      case 'WithStatement':
        add('with_forbidden', 'with statements are not allowed.', line);
        break;
      case 'DebuggerStatement':
        add('debugger_forbidden', 'debugger statements are not allowed.', line);
        break;
      case 'CallExpression': {
        const callee = node.callee;
        if (callee?.type === 'Identifier' && ['require', 'eval', 'Function', 'fetch', 'setTimeout', 'setInterval', 'setImmediate'].includes(callee.name)) {
          add('forbidden_call', `Calling ${callee.name}() is not allowed.`, line);
        }
        break;
      }
      case 'NewExpression': {
        const callee = node.callee;
        if (callee?.type === 'Identifier' && ['Function', 'WebSocket', 'XMLHttpRequest', 'Worker'].includes(callee.name)) {
          add('forbidden_constructor', `new ${callee.name}() is not allowed.`, line);
        }
        break;
      }
      case 'MemberExpression': {
        if (node.computed) {
          if (node.property?.type === 'Literal' && typeof node.property.value === 'string' && BANNED_PROPERTIES.has(node.property.value)) {
            add('banned_property', `Property "${node.property.value}" is not allowed.`, line);
          }
          if (isApiIdentifier(node.object)) add('api_allowlist', 'Computed property access on api is not allowed.', line);
        } else if (node.property?.type === 'Identifier') {
          const propName = node.property.name as string;
          if (BANNED_PROPERTIES.has(propName)) {
            add('banned_property', `Property ".${propName}" is not allowed.`, line);
          }
          checkApiMember(node);
          checkApiChain(node);
        }
        break;
      }
      default:
        break;
    }

    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'type') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const child of value) visit(child, node);
      } else if (value && typeof value === 'object' && typeof value.type === 'string') {
        visit(value, node);
      }
    }
  }

  visit(ast, null);
  void allowedApiProps;

  // Deduplicate issues by code/line/message.
  const seen = new Set<string>();
  const uniqueIssues = issues.filter((issue) => {
    const key = `${issue.code}:${issue.line ?? 0}:${issue.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { ok: uniqueIssues.length === 0, issues: uniqueIssues, imports, functions: collectFunctionNames(source) };
}

export function formatGateIssues(issues: GateIssue[]): string {
  return issues.map((i) => `${i.code}${i.line ? ` (line ${i.line})` : ''}: ${i.message}`).join('; ');
}
