import { describe, expect, it } from 'vitest';
import { runStaticGate } from '../src/library/staticGate.js';

const SKILL_HEADER = `/**
 * @skill sample
 * @desc A valid sample skill.
 * @params {"count":2}
 * @uses status, look_around
 * @interrupts health_low:8, hostile_in_view
 */`;

const TEST_HEADER = `/**
 * @test-for sample
 * @desc A valid sample test.
 */`;

const validSkill = (body: string): string => `${SKILL_HEADER}\nexport default async function (api, params) {\n${body}\n}\n`;
const validTest = (body: string): string => `${TEST_HEADER}\nexport default async function ({ api, expect, run }) {\n${body}\n}\n`;

describe('static gate: valid artifacts pass', () => {
  it('accepts a valid skill using allowlisted API methods', () => {
    const source = validSkill(`  const status = await api.status();
  const scene = await api.lookAround();
  const found = await api.scan('oak_log', params.radius || 8);
  if (!found.ok) return api.result.fail('no_scan', { suggest: 'look first' });
  await api.guard.check();
  await api.memory.addNote('world', 'saw a log', ['trees']);
  const notes = await api.memory.listNotes('world');
  return api.result.ok({ status, scene, notes });`);
    const result = runStaticGate(source, { kind: 'skill', name: 'sample' });
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.functions).toContain('default');
  });

  it('accepts a valid test using injected helpers and api.mock', () => {
    const source = validTest(`  api.mock.setResponse('scan', { ok: true, results: [{ handle: 'blk_test' }] });
  const result = await run({ radius: 4 });
  expect.ok(result);
  expect.called('goto');
  expect.calledWith('goto', { target: 'blk_test' });
  expect.notCalled('dig');
  api.mock.reset();`);
    const result = runStaticGate(source, { kind: 'test', name: 'sample' });
    expect(result.issues).toEqual([]);
  });

  it('accepts a valid lib helper with allowed imports', () => {
    const source = `/**
 * @lib helper
 * @desc Helper.
 */
import { clamp } from 'lib/common.js';
export function limit(n) { return clamp(n, 0, 10); }
export default async function (api) { return api.result.ok(); }`;
    const result = runStaticGate(source, { kind: 'lib', name: 'helper' });
    expect(result.issues).toEqual([]);
  });
});

describe('static gate: API allowlist and raw bot protection', () => {
  it('rejects raw bot and raw client access', () => {
    for (const body of [
      '  return api.bot;',
      '  return api._client;',
      '  return api.bot._client;',
    ]) {
      const result = runStaticGate(validSkill(body), { kind: 'skill', name: 'sample' });
      expect(result.ok).toBe(false);
      const codes = result.issues.map((i) => i.code);
      expect(codes.some((c) => c === 'api_allowlist' || c === 'banned_property' || c === 'banned_identifier')).toBe(true);
    }
  });

  it('rejects API methods outside the Player API allowlist', () => {
    const result = runStaticGate(validSkill('  return await api.findBlock("diamond_ore");'), { kind: 'skill', name: 'sample' });
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.code === 'api_allowlist' && i.message.includes('findBlock'))).toBe(true);
  });

  it('rejects computed api access and unknown memory methods', () => {
    const computed = runStaticGate(validSkill('  return await api["dig"]("blk_x");'), { kind: 'skill', name: 'sample' });
    expect(computed.ok).toBe(false);
    expect(computed.issues.some((i) => i.code === 'api_allowlist')).toBe(true);

    const memory = runStaticGate(validSkill('  return await api.memory.readBotFiles();'), { kind: 'skill', name: 'sample' });
    expect(memory.ok).toBe(false);
    expect(memory.issues.some((i) => i.code === 'api_allowlist' && i.message.includes('readBotFiles'))).toBe(true);
  });

  it('allows only result.ok/result.fail and guard.check', () => {
    const badResult = runStaticGate(validSkill('  return api.result.exfiltrate();'), { kind: 'skill', name: 'sample' });
    expect(badResult.ok).toBe(false);
    expect(badResult.issues.some((i) => i.code === 'api_allowlist')).toBe(true);
    const badGuard = runStaticGate(validSkill('  api.guard.bypass();'), { kind: 'skill', name: 'sample' });
    expect(badGuard.ok).toBe(false);
  });
});

describe('static gate: forbidden imports, globals, and bridging identifiers', () => {
  it('rejects disallowed imports and test imports', () => {
    const badImport = runStaticGate(`import fs from 'node:fs';\n${validSkill('  return api.result.ok();')}`, { kind: 'skill', name: 'sample' });
    expect(badImport.ok).toBe(false);
    expect(badImport.issues.some((i) => i.code === 'import_not_allowed')).toBe(true);

    const testImport = runStaticGate(`import { x } from 'lib/helper.js';\n${validTest('  return run({});')}`, { kind: 'test', name: 'sample' });
    expect(testImport.ok).toBe(false);
    expect(testImport.issues.some((i) => i.code === 'test_import_forbidden')).toBe(true);
  });

  it('rejects require, eval, dynamic import, process, fetch and constructor tricks', () => {
    const snippets = [
      '  const fs = require("fs");',
      '  eval("1+1");',
      '  await import("fs");',
      '  process.exit(1);',
      '  await fetch("http://example.com");',
      '  return api.constructor.constructor("return process")();',
      '  return globalThis.process;',
      '  const f = new Function("return 1");',
    ];
    for (const snippet of snippets) {
      const result = runStaticGate(validSkill(snippet), { kind: 'skill', name: 'sample' });
      expect(result.ok, snippet).toBe(false);
    }
  });

  it('rejects sandbox bridge identifiers and internal coverage helpers', () => {
    for (const ident of ['__hostBridge', '__cov', '__craftbotApi', '__getCoverage', '__setInterrupt']) {
      const result = runStaticGate(validSkill(`  const x = ${ident};`), { kind: 'skill', name: 'sample' });
      expect(result.ok, ident).toBe(false);
      expect(result.issues.some((i) => i.code === 'banned_identifier' || i.code === 'banned_property')).toBe(true);
    }
  });

  it('does not flag banned words used as object keys or member property names', () => {
    const result = runStaticGate(validSkill('  const x = { process: 1, bot: 2 };\n  return api.result.ok({ has_process: "process" in x, async: true });'), { kind: 'skill', name: 'sample' });
    expect(result.issues).toEqual([]);
  });
});

describe('static gate: shape and doc checks', () => {
  it('requires async default export with skill signature', () => {
    const missing = runStaticGate(`${SKILL_HEADER}\nexport const x = 1;\n`, { kind: 'skill', name: 'sample' });
    expect(missing.ok).toBe(false);
    expect(missing.issues.some((i) => i.code === 'missing_default_export')).toBe(true);

    const sync = runStaticGate(`${SKILL_HEADER}\nexport default function (api, params) { return api.result.ok(); }\n`, { kind: 'skill', name: 'sample' });
    expect(sync.ok).toBe(false);
    expect(sync.issues.some((i) => i.code === 'invalid_default_export')).toBe(true);

    const shortSig = runStaticGate(`${SKILL_HEADER}\nexport default async function (api) { return api.result.ok(); }\n`, { kind: 'skill', name: 'sample' });
    expect(shortSig.ok).toBe(false);
    expect(shortSig.issues.some((i) => i.code === 'invalid_signature')).toBe(true);
  });

  it('requires a valid doc header and matching names', () => {
    const noHeader = runStaticGate('export default async function (api, params) { return api.result.ok(); }', { kind: 'skill', name: 'sample' });
    expect(noHeader.ok).toBe(false);
    expect(noHeader.issues.some((i) => i.code === 'doc_header')).toBe(true);

    const wrongName = runStaticGate(validSkill('  return api.result.ok();'), { kind: 'skill', name: 'other' });
    expect(wrongName.ok).toBe(false);
    expect(wrongName.issues.some((i) => i.code === 'doc_header')).toBe(true);

    const badInterrupt = runStaticGate(`/** @skill sample @desc d @params {} @uses none @interrupts laser_eyes */\nexport default async function (api, params) { return api.result.ok(); }\n`, { kind: 'skill', name: 'sample' });
    expect(badInterrupt.ok).toBe(false);
    expect(badInterrupt.issues.some((i) => i.message.includes('laser_eyes'))).toBe(true);
  });

  it('catches syntax errors', () => {
    const broken = runStaticGate(validSkill('  const x = ;'), { kind: 'skill', name: 'sample' });
    expect(broken.ok).toBe(false);
    expect(broken.issues.some((i) => i.code === 'parse_error')).toBe(true);
  });
});
