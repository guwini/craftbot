export type FootingKind = 'flat' | 'step_up' | 'drop' | 'wall' | 'water' | 'lava' | 'open' | 'unknown';

export interface FootingCell {
  /** True when the cell blocks walking (solid block). */
  solid: boolean;
  /** Liquid type for water or lava cells. */
  liquid: 'water' | 'lava' | null;
  name: string | null;
  /** True when the block is not loaded / unknown. */
  unknown?: boolean;
}

export interface FootingColumn {
  kind: FootingKind;
  /** Height change in blocks for step_up and drop. */
  amount?: number;
  /** Block name for the surface or wall. */
  block?: string | null;
}

/**
 * Classify the walkable column one block away from the feet.
 * getCell(dy) returns the cell at feetY + dy in that column.
 */
export function classifyFootingColumn(getCell: (dy: number) => FootingCell): FootingColumn {
  const atFeet = getCell(0);
  if (atFeet.unknown) return { kind: 'unknown' };
  if (atFeet.liquid) return { kind: atFeet.liquid };
  if (atFeet.solid) {
    const above = getCell(1);
    if (above.unknown) return { kind: 'unknown' };
    if (above.solid) return { kind: 'wall', block: above.name };
    return { kind: 'step_up', amount: 1, block: atFeet.name };
  }
  for (let depth = 1; depth <= 3; depth += 1) {
    const cell = getCell(-depth);
    if (cell.unknown) return { kind: 'unknown' };
    if (cell.liquid) return { kind: cell.liquid };
    if (cell.solid) {
      if (depth === 1) return { kind: 'flat', block: cell.name };
      return { kind: 'drop', amount: depth - 1, block: cell.name };
    }
  }
  return { kind: 'open' };
}

export const FOOTING_DIRECTIONS = [
  'ahead',
  'ahead-right',
  'right',
  'behind-right',
  'behind',
  'behind-left',
  'left',
  'ahead-left',
] as const;

/**
 * One-block offsets for the 8 directions around the bot, relative to its
 * Minecraft yaw (0 faces south / +Z, positive yaw turns west / -X).
 */
export function footingOffsets(yaw: number): Array<{ label: string; dx: number; dz: number }> {
  const forwardX = -Math.sin(yaw);
  const forwardZ = Math.cos(yaw);
  const rightX = -Math.cos(yaw);
  const rightZ = -Math.sin(yaw);
  return FOOTING_DIRECTIONS.map((label, index) => {
    const angle = (index * Math.PI) / 4;
    const x = forwardX * Math.cos(angle) + rightX * Math.sin(angle);
    const z = forwardZ * Math.cos(angle) + rightZ * Math.sin(angle);
    // `|| 0` turns Math.round's -0 into a plain 0.
    return { label, dx: Math.round(x) || 0, dz: Math.round(z) || 0 };
  });
}

export function formatFooting(entries: Array<{ label: string; column: FootingColumn }>): string {
  const parts = entries.map(({ label, column }) => {
    switch (column.kind) {
      case 'flat':
        return `${label}: flat`;
      case 'step_up':
        return `${label}: step up ${column.amount ?? 1}${column.block ? ` (${column.block})` : ''}`;
      case 'drop':
        return `${label}: drop ${column.amount ?? 1}`;
      case 'wall':
        return `${label}: wall${column.block ? ` (${column.block})` : ''}`;
      case 'water':
        return `${label}: water`;
      case 'lava':
        return `${label}: lava`;
      case 'open':
        return `${label}: open`;
      default:
        return `${label}: unknown`;
    }
  });
  return parts.join('; ');
}
