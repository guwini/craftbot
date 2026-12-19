import crypto from 'node:crypto';
import { parse } from 'acorn';
import { extractFunctionsFromAst, type ExtractedFunction } from '../instrumentation.js';

export interface FunctionFingerprint {
  file: string;
  id: string;
  name: string;
  start_line: number;
  end_line: number;
  token_count: number;
  tokens: string[];
  hash: string;
}

export interface DuplicatePair {
  kind: 'exact' | 'near';
  file_a: string;
  function_a: string;
  line_a: number;
  file_b: string;
  function_b: string;
  line_b: number;
  similarity: number;
  token_count: number;
}

export interface DuplicateReport {
  functions_analyzed: number;
  duplicates: DuplicatePair[];
  near_duplicates: DuplicatePair[];
}

const MIN_EXACT_TOKENS = 14;
const MIN_NEAR_TOKENS = 18;

function collectBindingNames(node: any, out: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectBindingNames(item, out);
    return;
  }
  if (typeof node.type !== 'string') return;
  if (node.type === 'Identifier') {
    out.add(node.name);
    return;
  }
  if (node.type === 'ObjectPattern') {
    for (const prop of node.properties ?? []) {
      if (prop.type === 'RestElement') collectBindingNames(prop.argument, out);
      else {
        if (prop.computed) collectBindingNames(prop.key, out);
        collectBindingNames(prop.value, out);
      }
    }
    return;
  }
  if (node.type === 'ArrayPattern') {
    for (const el of node.elements ?? []) collectBindingNames(el, out);
    return;
  }
  if (node.type === 'AssignmentPattern') {
    collectBindingNames(node.left, out);
    return;
  }
  if (node.type === 'RestElement') {
    collectBindingNames(node.argument, out);
    return;
  }
  // Nested functions have their own params; they do not bind in the outer scope.
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') return;
  for (const key of ['id', 'params']) {
    if (node[key]) collectBindingNames(node[key], out);
  }
  if (node.type === 'VariableDeclaration') {
    for (const decl of node.declarations ?? []) collectBindingNames(decl.id, out);
  }
  if (node.type === 'CatchClause' && node.param) collectBindingNames(node.param, out);
  for (const key of Object.keys(node)) {
    if (['loc', 'start', 'end', 'type', 'id', 'params'].includes(key)) continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value) if (child && typeof child.type === 'string') collectBindingNames(child, out);
    } else if (value && typeof value === 'object' && typeof value.type === 'string') {
      collectBindingNames(value, out);
    }
  }
}

function localBindings(fn: ExtractedFunction): Map<string, string> {
  const names = new Set<string>();
  for (const param of fn.node.params ?? []) collectBindingNames(param, names);
  // Walk the body to find declarations; skip nested function bodies for their own bindings
  // except hoisted function declaration names which bind locally.
  function scan(node: any): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) scan(item);
      return;
    }
    if (typeof node.type !== 'string') return;
    if (node.type === 'VariableDeclarator') {
      collectBindingNames(node.id, names);
      scan(node.init);
      return;
    }
    if (node.type === 'FunctionDeclaration') {
      if (node.id?.name) names.add(node.id.name);
      return;
    }
    if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') return;
    if (node.type === 'CatchClause' && node.param) collectBindingNames(node.param, names);
    for (const key of Object.keys(node)) {
      if (['loc', 'start', 'end', 'type'].includes(key)) continue;
      const value = node[key];
      if (Array.isArray(value)) for (const child of value) scan(child);
      else if (value && typeof value === 'object' && typeof value.type === 'string') scan(value);
    }
  }
  scan(fn.node.body);
  const map = new Map<string, string>();
  let counter = 0;
  for (const name of names) map.set(name, `v${counter++}`);
  return map;
}

function normalizeLiteral(value: unknown): string {
  if (value === null) return 'lit:null';
  if (typeof value === 'string') return 'lit:str';
  if (typeof value === 'number') return Number.isInteger(value) ? (value === 0 || value === 1 ? `lit:int:${value}` : 'lit:int') : 'lit:num';
  if (typeof value === 'boolean') return `lit:bool:${value}`;
  if (typeof value === 'bigint') return 'lit:bigint';
  if (value instanceof RegExp) return 'lit:regex';
  return 'lit:other';
}

/**
 * Normalized token stream for a function. Local variable names are
 * alpha-renamed in declaration order, literals are generalized, property
 * names and API method names stay literal. Two structurally identical
 * functions (renamed locals, different literal values) share a hash.
 */
export function functionTokens(fn: ExtractedFunction): string[] {
  const locals = localBindings(fn);
  const tokens: string[] = [];

  function walk(node: any, parent: any, key: string | null): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, parent, key);
      return;
    }
    if (typeof node.type !== 'string') return;
    switch (node.type) {
      case 'Identifier': {
        const isNonComputedProp = (parent?.type === 'MemberExpression' && parent.property === node && !parent.computed)
          || (parent?.type === 'Property' && parent.key === node && !parent.computed && !parent.shorthand);
        if (isNonComputedProp) return;
        const local = locals.get(node.name);
        tokens.push(local ? `local:${local}` : `id:${node.name}`);
        return;
      }
      case 'PrivateIdentifier':
        tokens.push(`id:#${node.name}`);
        return;
      case 'Literal':
        tokens.push(normalizeLiteral(node.value));
        return;
      case 'TemplateElement':
        tokens.push('tpl:str');
        return;
      case 'MemberExpression': {
        tokens.push(node.optional ? 'member?:' : 'member:');
        walk(node.object, node, 'object');
        if (node.computed) {
          tokens.push('computed');
          walk(node.property, node, 'property');
        } else if (node.property?.type === 'Identifier') {
          tokens.push(`prop:${node.property.name}`);
        } else {
          walk(node.property, node, 'property');
        }
        return;
      }
      case 'Property': {
        tokens.push('prop:');
        if (!node.computed && (node.key?.type === 'Identifier' || node.key?.type === 'Literal' || node.key?.type === 'PrivateIdentifier')) {
          tokens.push(`key:${String(node.key.name ?? node.key.value)}`);
        } else {
          tokens.push('computed_key');
          walk(node.key, node, 'key');
        }
        walk(node.value, node, 'value');
        return;
      }
      case 'VariableDeclarator':
        tokens.push('decl:');
        walk(node.id, node, 'id');
        if (node.init) {
          tokens.push('init:');
          walk(node.init, node, 'init');
        }
        return;
      default:
        break;
    }
    tokens.push(node.type);
    for (const childKey of Object.keys(node)) {
      if (['loc', 'start', 'end', 'type', 'raw', 'regex', 'bigint', 'sourceFile'].includes(childKey)) continue;
      if (childKey === 'params' && node.type === 'FunctionDeclaration') continue;
      const value = node[childKey];
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child === 'object') walk(child, node, childKey);
      } else if (value && typeof value === 'object' && typeof value.type === 'string') {
        walk(value, node, childKey);
      }
    }
  }

  // Parameters are normalized as a signature; body follows.
  tokens.push('params:');
  for (const param of fn.node.params ?? []) walk(param, fn.node, 'params');
  tokens.push('body:');
  walk(fn.node.body, fn.node, 'body');
  return tokens;
}

export function hashTokens(tokens: string[]): string {
  return crypto.createHash('sha256').update(tokens.join('\u001f')).digest('hex').slice(0, 16);
}

function shingles(tokens: string[], size = 2): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + size <= tokens.length; i += 1) out.add(tokens.slice(i, i + size).join('\u001f'));
  return out;
}

export function tokenSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  if (a.length === b.length && a.every((token, i) => token === b[i])) return 1;
  const sa = shingles(a);
  const sb = shingles(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let intersection = 0;
  for (const item of sa) if (sb.has(item)) intersection += 1;
  return intersection / (sa.size + sb.size - intersection);
}

export function fingerprintFile(file: string, source: string): FunctionFingerprint[] {
  let ast: any;
  try {
    ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  } catch {
    return [];
  }
  const functions = extractFunctionsFromAst(ast, source, file);
  return functions.map((fn) => {
    const tokens = functionTokens(fn);
    return {
      file,
      id: fn.id,
      name: fn.name,
      start_line: fn.startLine,
      end_line: fn.endLine,
      token_count: tokens.length,
      tokens,
      hash: hashTokens(tokens),
    };
  });
}

/**
 * Duplicate and near-duplicate function detection across files. Uses AST
 * normalization + canonical hashing for exact clones and token-shingle
 * Jaccard similarity for near clones.
 */
export function analyzeDuplicates(files: Array<{ file: string; source: string }>, similarityThreshold = 0.8): DuplicateReport {
  const fingerprints: FunctionFingerprint[] = [];
  for (const file of files) {
    fingerprints.push(...fingerprintFile(file.file, file.source));
  }
  const duplicates: DuplicatePair[] = [];
  const near: DuplicatePair[] = [];
  for (let i = 0; i < fingerprints.length; i += 1) {
    for (let j = i + 1; j < fingerprints.length; j += 1) {
      const a = fingerprints[i];
      const b = fingerprints[j];
      if (a.file === b.file) continue;
      if (a.token_count < MIN_EXACT_TOKENS || b.token_count < MIN_EXACT_TOKENS) continue;
      if (a.hash === b.hash) {
        duplicates.push({
          kind: 'exact',
          file_a: a.file, function_a: a.name, line_a: a.start_line,
          file_b: b.file, function_b: b.name, line_b: b.start_line,
          similarity: 1,
          token_count: Math.max(a.token_count, b.token_count),
        });
        continue;
      }
      if (a.token_count < MIN_NEAR_TOKENS || b.token_count < MIN_NEAR_TOKENS) continue;
      if (Math.min(a.token_count, b.token_count) / Math.max(a.token_count, b.token_count) < 0.6) continue;
      const sim = tokenSimilarity(a.tokens, b.tokens);
      if (sim >= similarityThreshold) {
        near.push({
          kind: 'near',
          file_a: a.file, function_a: a.name, line_a: a.start_line,
          file_b: b.file, function_b: b.name, line_b: b.start_line,
          similarity: Math.round(sim * 100) / 100,
          token_count: Math.max(a.token_count, b.token_count),
        });
      }
    }
  }
  near.sort((x, y) => y.similarity - x.similarity);
  duplicates.sort((x, y) => y.token_count - x.token_count);
  return { functions_analyzed: fingerprints.length, duplicates: duplicates.slice(0, 50), near_duplicates: near.slice(0, 50) };
}
