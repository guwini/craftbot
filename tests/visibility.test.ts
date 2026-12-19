import { describe, expect, it } from 'vitest';
import {
  floodVisibleBlocks,
  hasLineOfSightVoxel,
  isInFov,
  isPointVisible,
  raycastLineOfSight,
  type VisibilityConfig,
} from '../src/perception/visibility.js';

const cfg: VisibilityConfig = {
  horizontalFovDeg: 90,
  verticalFovDeg: 90,
  nearRadius: 0.1,
  blockViewDistance: 10,
  entityViewDistance: 20,
};

const pose = { eye: { x: 0.5, y: 2.5, z: 0.5 }, yaw: 0, pitch: 0 };
const nothingOpaque = () => false;

describe('visibility filter: FOV', () => {
  it('accepts a target straight ahead and rejects one behind', () => {
    expect(isInFov({ x: 0.5, y: 2.5, z: 5.5 }, pose, cfg)).toBe(true);
    expect(isInFov({ x: 0.5, y: 2.5, z: -5.5 }, pose, cfg)).toBe(false);
  });

  it('rejects a target outside the horizontal cone', () => {
    // 90 degree horizontal FOV => half-angle 45; 60 degrees right is outside.
    const target = { x: 0.5 + 5 * Math.sin((60 * Math.PI) / 180), y: 2.5, z: 0.5 + 5 * Math.cos((60 * Math.PI) / 180) };
    expect(isInFov(target, pose, cfg)).toBe(false);
    const inside = { x: 0.5 + 5 * Math.sin((30 * Math.PI) / 180), y: 2.5, z: 0.5 + 5 * Math.cos((30 * Math.PI) / 180) };
    expect(isInFov(inside, pose, cfg)).toBe(true);
  });

  it('allows things inside the small near radius even outside the cone', () => {
    expect(isInFov({ x: 0.5, y: 2.5, z: 0.0 }, pose, cfg)).toBe(false);
    expect(isInFov({ x: 0.5, y: 2.5, z: 0.05 }, { ...pose, eye: { x: 0.5, y: 2.5, z: 0.0 } }, cfg)).toBe(true);
  });

  it('honors pitch: looking straight down should not see far ahead at eye level', () => {
    const down = { ...pose, pitch: Math.PI / 2 };
    expect(isInFov({ x: 0.5, y: 2.5, z: 5.5 }, down, cfg)).toBe(false);
    expect(isInFov({ x: 0.5, y: 0.0, z: 0.5 }, down, cfg)).toBe(true);
  });
});

describe('visibility filter: line of sight', () => {
  const wall = (x: number, y: number, z: number): boolean => z === 3 && y === 2 && x >= -2 && x <= 2;
  const eye = { x: 0.5, y: 2.5, z: 0.5 };
  const target = { x: 0.5, y: 2.5, z: 5.5 };

  it('has clear line of sight when nothing opaque lies between', () => {
    expect(hasLineOfSightVoxel(eye, target, nothingOpaque)).toBe(true);
    expect(raycastLineOfSight(eye, target, nothingOpaque)).toBe(true);
  });

  it('is blocked by an opaque cell between eye and target', () => {
    expect(hasLineOfSightVoxel(eye, target, wall)).toBe(false);
    expect(raycastLineOfSight(eye, target, wall)).toBe(false);
  });

  it('ignores the start and target cells themselves', () => {
    const opaqueEverything = () => true;
    expect(hasLineOfSightVoxel({ x: 2.5, y: 3.5, z: 2.5 }, { x: 2.5, y: 3.5, z: 2.8 }, opaqueEverything)).toBe(true);
    // Same cell target: trivially visible.
    expect(hasLineOfSightVoxel(eye, { x: 0.6, y: 2.6, z: 0.6 }, opaqueEverything)).toBe(true);
  });

  it('requires FOV, range and line of sight together for points', () => {
    expect(isPointVisible(target, pose, cfg, nothingOpaque)).toBe(true);
    expect(isPointVisible(target, { ...pose, yaw: Math.PI }, cfg, nothingOpaque)).toBe(false);
    expect(isPointVisible({ x: 0.5, y: 2.5, z: 50 }, pose, cfg, nothingOpaque)).toBe(false);
    expect(isPointVisible(target, pose, cfg, wall)).toBe(false);
  });
});

describe('visibility filter: flood-fill culling', () => {
  it('finds visible surface blocks and never cells behind an opaque wall', () => {
    // A wall plane at z = 2 blocks the cone; a block behind it at z = 4 must not appear.
    const isOpaque = (x: number, y: number, z: number): boolean => {
      if (z === 2) return true;
      return x === 0 && y === 2 && z === 4;
    };
    const result = floodVisibleBlocks({
      pose: { eye: { x: 0.5, y: 2.5, z: 0.5 }, yaw: 0, pitch: 0 },
      config: { ...cfg, blockViewDistance: 8 },
      isOpaque,
      maxCells: 5000,
    });
    const keys = new Set(result.blocks.map((b) => `${b.x},${b.y},${b.z}`));
    expect(keys.has('0,2,2')).toBe(true);
    expect(keys.has('0,2,4')).toBe(false);
    expect(result.blocks.every((b) => b.z <= 2)).toBe(true);
    expect(result.truncated).toBe(false);
  });

  it('respects maxCells and reports truncation', () => {
    const open = () => false;
    const result = floodVisibleBlocks({
      pose,
      config: { ...cfg, blockViewDistance: 10, horizontalFovDeg: 360, verticalFovDeg: 180 },
      isOpaque: open,
      maxCells: 5,
    });
    expect(result.truncated).toBe(true);
    expect(result.visitedCells).toBeLessThanOrEqual(6);
  });
});
