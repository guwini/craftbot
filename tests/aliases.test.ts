import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AliasStore,
  listAliasViews,
  makeAliasEntry,
  pruneExpiredAliases,
  resolveAlias,
  validateNewAlias,
  type AliasMap,
} from '../src/library/aliases.js';

const NOW = new Date('2026-01-15T12:00:00.000Z');
const earlier = (days: number): Date => new Date(NOW.getTime() - days * 86400 * 1000);

describe('alias resolution', () => {
  it('resolves a chain to the final skill and records the chain', () => {
    const map: AliasMap = {
      old_chop: makeAliasEntry('old_chop', 'mid_chop', 30, earlier(1)),
      mid_chop: makeAliasEntry('mid_chop', 'chop_tree', 30, earlier(1)),
    };
    const res = resolveAlias(map, 'old_chop', NOW);
    expect(res.resolved).toBe('chop_tree');
    expect(res.chain).toEqual(['old_chop', 'mid_chop', 'chop_tree']);
    expect(res.expired).toBe(false);
    expect(res.cycle).toBe(false);
    expect(res.alias?.to).toBe('mid_chop');
  });

  it('returns the input unchanged when there is no alias', () => {
    const res = resolveAlias({}, 'chop_tree', NOW);
    expect(res.resolved).toBe('chop_tree');
    expect(res.chain).toEqual(['chop_tree']);
    expect(res.expired).toBe(false);
  });

  it('stops at an expired alias and marks it expired', () => {
    const map: AliasMap = {
      old_name: makeAliasEntry('old_name', 'new_name', 1, earlier(5)),
    };
    const res = resolveAlias(map, 'old_name', NOW);
    expect(res.resolved).toBe('old_name');
    expect(res.expired).toBe(true);
    expect(res.cycle).toBe(false);
  });

  it('detects cycles instead of looping forever', () => {
    const map: AliasMap = {
      a: makeAliasEntry('a', 'b', 30, earlier(1)),
      b: makeAliasEntry('b', 'a', 30, earlier(1)),
    };
    const res = resolveAlias(map, 'a', NOW);
    expect(res.cycle).toBe(true);
    expect(res.expired).toBe(false);
    const self = resolveAlias({ loop: makeAliasEntry('loop', 'loop', 30, earlier(1)) }, 'loop', NOW);
    expect(self.cycle).toBe(true);
  });
});

describe('alias validation and expiry', () => {
  it('rejects invalid names, self-aliases and cycles', () => {
    expect(validateNewAlias({}, 'Bad Name', 'target', NOW)).toContain('must match');
    expect(validateNewAlias({}, 'aa', 'aa', NOW)).toContain('itself');
    const map: AliasMap = { alpha: makeAliasEntry('alpha', 'beta', 30, earlier(1)) };
    const err = validateNewAlias(map, 'beta', 'alpha', NOW);
    expect(err).toContain('cycle');
    expect(validateNewAlias(map, 'gamma', 'alpha', NOW)).toBeNull();
  });

  it('prunes only expired aliases and lists active status', () => {
    const map: AliasMap = {
      live: makeAliasEntry('live', 'target', 30, earlier(1)),
      stale: makeAliasEntry('stale', 'target', 1, earlier(5)),
    };
    const views = listAliasViews(map, NOW);
    expect(views.find((v) => v.from === 'live')?.active).toBe(true);
    expect(views.find((v) => v.from === 'stale')?.expired).toBe(true);
    const removed = pruneExpiredAliases(map, NOW);
    expect(removed).toEqual(['stale']);
    expect(Object.keys(map)).toEqual(['live']);
  });

  it('works through the file-backed AliasStore', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftbot-alias-'));
    const file = path.join(dir, 'aliases.json');
    try {
      const store = new AliasStore(file, 30, () => NOW);
      await store.addAlias('old_skill', 'new_skill', 10);
      expect((await store.resolve('old_skill')).resolved).toBe('new_skill');
      expect(await store.resolveActive('old_skill')).toBe('new_skill');
      const views = await store.list();
      expect(views).toHaveLength(1);
      expect(views[0].active).toBe(true);
      await expect(store.addAlias('new_skill', 'old_skill')).rejects.toThrow(/cycle/);
      expect(await store.removeAlias('old_skill')).toBe(true);
      expect(await store.removeAlias('old_skill')).toBe(false);
      expect((await store.resolve('old_skill')).resolved).toBe('old_skill');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
