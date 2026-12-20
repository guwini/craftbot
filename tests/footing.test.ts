import { describe, expect, it } from 'vitest';
import { classifyFootingColumn, footingOffsets, formatFooting, type FootingCell } from '../src/perception/footing.js';

const air: FootingCell = { solid: false, liquid: null, name: 'air' };
const stone: FootingCell = { solid: true, liquid: null, name: 'stone' };
const dirt: FootingCell = { solid: true, liquid: null, name: 'dirt' };
const water: FootingCell = { solid: false, liquid: 'water', name: 'water' };
const lava: FootingCell = { solid: false, liquid: 'lava', name: 'lava' };
const unknown: FootingCell = { solid: false, liquid: null, name: null, unknown: true };

function column(cells: Record<number, FootingCell>): (dy: number) => FootingCell {
  return (dy: number): FootingCell => cells[dy] ?? air;
}

describe('footing classification', () => {
  it('classifies flat ground, a one-block step up, a wall, drops and open air', () => {
    expect(classifyFootingColumn(column({ '-1': stone }))).toEqual({ kind: 'flat', block: 'stone' });
    expect(classifyFootingColumn(column({ '0': dirt, '1': air }))).toEqual({ kind: 'step_up', amount: 1, block: 'dirt' });
    expect(classifyFootingColumn(column({ '0': stone, '1': stone }))).toEqual({ kind: 'wall', block: 'stone' });
    expect(classifyFootingColumn(column({ '-2': stone }))).toEqual({ kind: 'drop', amount: 1, block: 'stone' });
    expect(classifyFootingColumn(column({ '-3': stone }))).toEqual({ kind: 'drop', amount: 2, block: 'stone' });
    expect(classifyFootingColumn(column({}))).toEqual({ kind: 'open' });
  });

  it('classifies water, lava and unknown cells', () => {
    expect(classifyFootingColumn(column({ '0': water }))).toEqual({ kind: 'water' });
    expect(classifyFootingColumn(column({ '0': lava }))).toEqual({ kind: 'lava' });
    expect(classifyFootingColumn(column({ '-1': air, '-2': water }))).toEqual({ kind: 'water' });
    expect(classifyFootingColumn(column({ '0': stone, '1': unknown }))).toEqual({ kind: 'unknown' });
    expect(classifyFootingColumn(column({ '-1': unknown }))).toEqual({ kind: 'unknown' });
  });
});

describe('footing offsets and text', () => {
  it('maps the 8 directions at yaw 0 (facing south / +Z)', () => {
    const byLabel = Object.fromEntries(footingOffsets(0).map((o) => [o.label, [o.dx, o.dz]]));
    expect(footingOffsets(0)).toHaveLength(8);
    expect(byLabel.ahead).toEqual([0, 1]);
    expect(byLabel.behind).toEqual([0, -1]);
    expect(byLabel.right).toEqual([-1, 0]);
    expect(byLabel.left).toEqual([1, 0]);
  });

  it('formats a footing line', () => {
    const text = formatFooting([
      { label: 'ahead', column: { kind: 'step_up', amount: 1, block: 'dirt' } },
      { label: 'right', column: { kind: 'flat', block: 'stone' } },
      { label: 'behind', column: { kind: 'drop', amount: 2, block: 'stone' } },
      { label: 'left', column: { kind: 'lava' } },
    ]);
    expect(text).toBe('ahead: step up 1 (dirt); right: flat; behind: drop 2; left: lava');
  });
});
