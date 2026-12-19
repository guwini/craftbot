import { describe, expect, it } from 'vitest';
import {
  buildToolSequences,
  mineNgrams,
  normalizeToolCall,
  type TraceSequenceRow,
} from '../src/library/analysis/ngram.js';

describe('normalizeToolCall', () => {
  it('keeps stable arguments and drops coordinates, handles and volatile numbers', () => {
    expect(normalizeToolCall('scan', { name: 'IRON_ORE', radius: 16 })).toBe('scan(name=iron_ore)');
    expect(normalizeToolCall('scan', { name: 'blk_ab12cd', radius: 4 })).toBe('scan(name=#handle)');
    expect(normalizeToolCall('goto', { target: { x: 1, y: 2, z: 3 }, range: 2 })).toBe('goto');
    expect(normalizeToolCall('look_around', {})).toBe('look_around');
    expect(normalizeToolCall('move', { forward: 1, duration_ms: 500 })).toBe('move');
  });
});

describe('buildToolSequences', () => {
  const row = (session_id: string, tool: string, args: unknown, ts: number): TraceSequenceRow => ({
    session_id,
    tool,
    args_json: JSON.stringify(args),
    ts,
  });

  it('groups calls per session, excludes polling/meta tools and splits on long gaps', () => {
    const rows: TraceSequenceRow[] = [
      row('s1', 'look_around', {}, 1_000),
      row('s1', 'events_wait', {}, 1_100),
      row('s1', 'scan', { name: 'log' }, 2_000),
      row('s1', 'jobs_status', {}, 2_100),
      row('s1', 'goto', { range: 2 }, 3_000),
      // gap > 5 minutes starts a new sequence
      row('s1', 'look_around', {}, 400_000),
      row('s1', 'skills_run', { name: 'chop' }, 400_500),
      // another session
      row('s2', 'look_around', {}, 402_000),
      row('s2', 'scan', { name: 'log' }, 402_500),
    ];
    const seqs = buildToolSequences(rows);
    expect(seqs).toEqual([
      ['look_around', 'scan(name=log)', 'goto'],
      ['look_around'],
      ['look_around', 'scan(name=log)'],
    ]);
  });
});

describe('mineNgrams', () => {
  it('finds repeated contiguous sequences with support >= minSupport', () => {
    const sequences = [
      ['look_around', 'scan(name=log)', 'goto', 'dig'],
      ['look_around', 'scan(name=log)', 'goto', 'dig'],
    ];
    const grams = mineNgrams(sequences, { minLength: 2, maxLength: 4, minSupport: 2 });
    const top = grams.find((g) => g.length === 4);
    expect(top).toBeDefined();
    expect(top?.support).toBe(2);
    expect(top?.tokens).toEqual(['look_around', 'scan(name=log)', 'goto', 'dig']);
    // The 2-gram with the same support is fully contained in the longer kept n-gram, so suppressed.
    expect(grams.some((g) => g.length === 2 && g.tokens[0] === 'look_around' && g.tokens[1] === 'scan(name=log)')).toBe(false);
  });

  it('keeps a shorter contained n-gram when its support is higher than the longer one', () => {
    const grams = mineNgrams([['a', 'b', 'c'], ['a', 'b', 'c'], ['a', 'b']], { minLength: 2, maxLength: 3, minSupport: 2 });
    expect(grams.map((g) => g.tokens.join('>'))).toEqual(['a>b', 'a>b>c']);
    expect(grams[0].support).toBe(3);
    expect(grams[1].support).toBe(2);
  });

  it('returns nothing below minSupport', () => {
    expect(mineNgrams([['a', 'b', 'c']], { minLength: 2, maxLength: 3, minSupport: 2 })).toEqual([]);
  });
});
