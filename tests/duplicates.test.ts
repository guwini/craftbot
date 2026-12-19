import { describe, expect, it } from 'vitest';
import { analyzeDuplicates, fingerprintFile, tokenSimilarity } from '../src/library/analysis/duplicates.js';

const BASE = `/** @skill base @desc base @params {} @uses none @interrupts none */
export default async function (api, params = {}) {
  const count = Number(params.count || 2);
  const found = await api.scan('oak_log', count);
  if (!found || !Array.isArray(found.results)) return api.result.fail('no_results');
  const first = found.results[0];
  if (!first) return api.result.fail('empty');
  const walked = await api.goto(first.handle, 2);
  if (!walked.ok) return api.result.fail('walk_failed');
  const dug = await api.dig(first.handle);
  if (!dug.ok) return api.result.fail('dig_failed');
  const picked = await api.collectDrops({ radius: 6 });
  return api.result.ok({ dug: dug.ok, picked: picked.ok, count });
}
`;

// Same structure, different names, different string/number literals.
const RENAMED_CLONE = `/** @skill clone @desc clone @params {} @uses none @interrupts none */
export default async function (api, options = {}) {
  const amount = Number(options.count || 9);
  const list = await api.scan('birch_log', amount);
  if (!list || !Array.isArray(list.results)) return api.result.fail('different_a');
  const candidate = list.results[0];
  if (!candidate) return api.result.fail('different_b');
  const step = await api.goto(candidate.handle, 3);
  if (!step.ok) return api.result.fail('different_c');
  const broken = await api.dig(candidate.handle);
  if (!broken.ok) return api.result.fail('different_d');
  const loot = await api.collectDrops({ radius: 9 });
  return api.result.ok({ dug: broken.ok, picked: loot.ok, count: amount });
}
`;

// Near clone: extra statement and slightly different shape.
const NEAR_CLONE = `${BASE.replace('  const picked = await api.collectDrops({ radius: 6 });', '  const spare = await api.equipBestTool({ block: \'oak_log\' });\n  const picked = await api.collectDrops({ radius: 6 });')}`;

const DIFFERENT = `/** @skill other @desc other @params {} @uses none @interrupts none */
export default async function (api, params = {}) {
  const status = await api.status();
  if (!status.ok) return api.result.fail('offline');
  const inv = await api.inventory();
  const food = (inv.items || []).find((item) => item.name === 'bread');
  if (!food) return api.result.fail('no_food');
  const eaten = await api.eat('bread');
  return api.result.ok({ health: status.health, ate: eaten.ok });
}
`;

describe('duplicate detector', () => {
  it('detects exact duplicates despite alpha-renamed locals and different literals', () => {
    const report = analyzeDuplicates([
      { file: 'skills/base.js', source: BASE },
      { file: 'skills/clone.js', source: RENAMED_CLONE },
    ]);
    expect(report.functions_analyzed).toBeGreaterThanOrEqual(2);
    expect(report.duplicates.length).toBe(1);
    const pair = report.duplicates[0];
    expect(pair.kind).toBe('exact');
    expect(pair.similarity).toBe(1);
    expect(new Set([pair.file_a, pair.file_b])).toEqual(new Set(['skills/base.js', 'skills/clone.js']));
    expect(pair.token_count).toBeGreaterThan(20);
  });

  it('detects near-duplicates above the similarity threshold and ignores different code', () => {
    const report = analyzeDuplicates([
      { file: 'skills/base.js', source: BASE },
      { file: 'skills/near.js', source: NEAR_CLONE },
      { file: 'skills/other.js', source: DIFFERENT },
    ], 0.8);
    expect(report.duplicates.length).toBe(0);
    expect(report.near_duplicates.length).toBeGreaterThanOrEqual(1);
    const pair = report.near_duplicates[0];
    expect(pair.kind).toBe('near');
    expect(pair.similarity).toBeGreaterThanOrEqual(0.8);
    expect(pair.similarity).toBeLessThan(1);
    const involved = [pair.file_a, pair.file_b];
    expect(involved.some((f) => f === 'skills/other.js')).toBe(false);
  });

  it('does not report tiny or same-file matches', () => {
    const tinyA = 'export default async function (api) { return api.result.ok(); }';
    const tinyB = 'export default async function (api) { return api.result.ok(); }';
    const report = analyzeDuplicates([
      { file: 'skills/a.js', source: tinyA },
      { file: 'skills/b.js', source: tinyB },
    ]);
    expect(report.duplicates.length).toBe(0);
    expect(report.near_duplicates.length).toBe(0);

    const fp = fingerprintFile('skills/base.js', BASE);
    const selfReport = analyzeDuplicates([{ file: 'skills/base.js', source: BASE }]);
    expect(fp.length).toBeGreaterThanOrEqual(1);
    expect(selfReport.duplicates.length).toBe(0);
    expect(tokenSimilarity(fp[0].tokens, fp[0].tokens)).toBe(1);
    expect(tokenSimilarity(fp[0].tokens, [])).toBe(0);
  });
});
