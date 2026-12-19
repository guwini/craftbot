import { add, dot, floorVec, scale, sub, type Vec3Like } from '../util/geometry.js';

export interface VisibilityConfig {
  horizontalFovDeg: number;
  verticalFovDeg: number;
  nearRadius: number;
  blockViewDistance: number;
  entityViewDistance: number;
}

export interface ViewPose {
  eye: Vec3Like;
  yaw: number;
  pitch: number;
}

export function visibilityConfigFrom(cfg: {
  horizontal_fov_deg: number;
  vertical_fov_deg: number;
  near_radius: number;
  block_view_distance: number;
  entity_view_distance: number;
}): VisibilityConfig {
  return {
    horizontalFovDeg: cfg.horizontal_fov_deg,
    verticalFovDeg: cfg.vertical_fov_deg,
    nearRadius: cfg.near_radius,
    blockViewDistance: cfg.block_view_distance,
    entityViewDistance: cfg.entity_view_distance,
  };
}

/**
 * True when target is inside the horizontal and vertical view cone, or within
 * the small near radius (things a player would notice beside or below them).
 * Line of sight is checked separately.
 */
export function isInFov(target: Vec3Like, pose: ViewPose, cfg: VisibilityConfig): boolean {
  const v = sub(target, pose.eye);
  const dist = Math.hypot(v.x, v.y, v.z);
  if (dist <= cfg.nearRadius) return true;

  const yaw = pose.yaw;
  const pitch = pose.pitch;
  const sinY = Math.sin(yaw);
  const cosY = Math.cos(yaw);
  const sinP = Math.sin(pitch);
  const cosP = Math.cos(pitch);

  const horizontalForward: Vec3Like = { x: -sinY, y: 0, z: cosY };
  const right: Vec3Like = { x: -cosY, y: 0, z: -sinY };
  const forward: Vec3Like = {
    x: -sinY * cosP,
    y: -sinP,
    z: cosY * cosP,
  };
  const up: Vec3Like = {
    x: -sinY * sinP,
    y: cosP,
    z: cosY * sinP,
  };

  const horizontalAngle = Math.atan2(dot(v, right), dot(v, horizontalForward));
  const verticalAngle = Math.atan2(dot(v, up), dot(v, forward));

  const halfH = (cfg.horizontalFovDeg * Math.PI) / 360;
  const halfV = (cfg.verticalFovDeg * Math.PI) / 360;
  return Math.abs(horizontalAngle) <= halfH + 1e-9 && Math.abs(verticalAngle) <= halfV + 1e-9;
}

export function isOpaqueAt(eye: Vec3Like, step: Vec3Like, fovCfg: VisibilityConfig, isOpaque: (x: number, y: number, z: number) => boolean): boolean {
  const cell = add(floorVec(eye), scale(step, 1));
  return isOpaque(cell.x, cell.y, cell.z) && isInFov({ x: cell.x + 0.5, y: cell.y + 0.5, z: cell.z + 0.5 }, { eye, yaw: 0, pitch: 0 }, fovCfg);
}

export interface VisibleBlock {
  x: number;
  y: number;
  z: number;
  distance: number;
}

export interface FloodFillOptions {
  pose: ViewPose;
  config: VisibilityConfig;
  /** Returns true for blocks that stop sight (solid, leaves, lava, ...). */
  isOpaque: (x: number, y: number, z: number) => boolean;
  maxCells?: number;
}

export interface FloodFillResult {
  blocks: VisibleBlock[];
  visitedCells: number;
  truncated: boolean;
}

const NEIGHBORS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
];

/**
 * Cheap visibility culling: flood fill from the eye through transparent cells
 * inside the view cone. Every opaque cell touching a reachable transparent
 * cell is a visible surface block. Blocks behind walls are never reached.
 */
export function floodVisibleBlocks(options: FloodFillOptions): FloodFillResult {
  const { pose, config, isOpaque } = options;
  const maxCells = options.maxCells ?? 100000;
  const start = floorVec(pose.eye);
  const startKey = `${start.x},${start.y},${start.z}`;
  const seen = new Set<string>([startKey]);
  const queue: Vec3Like[] = [start];
  const blocks: VisibleBlock[] = [];
  const blockKeys = new Set<string>();
  let head = 0;
  let visitedCells = 0;
  let truncated = false;

  const maxDistSq = config.blockViewDistance * config.blockViewDistance;

  while (head < queue.length) {
    const cell = queue[head++];
    visitedCells += 1;
    if (visitedCells > maxCells) {
      truncated = true;
      break;
    }

    for (const [dx, dy, dz] of NEIGHBORS) {
      const nx = cell.x + dx;
      const ny = cell.y + dy;
      const nz = cell.z + dz;
      const center: Vec3Like = { x: nx + 0.5, y: ny + 0.5, z: nz + 0.5 };
      const distSq = (center.x - pose.eye.x) ** 2 + (center.y - pose.eye.y) ** 2 + (center.z - pose.eye.z) ** 2;
      if (distSq > maxDistSq) continue;

      const key = `${nx},${ny},${nz}`;
      const opaque = isOpaque(nx, ny, nz);
      if (opaque) {
        if (!blockKeys.has(key) && isInFov(center, pose, config)) {
          blockKeys.add(key);
          blocks.push({ x: nx, y: ny, z: nz, distance: Math.round(Math.sqrt(distSq) * 100) / 100 });
        }
        continue;
      }

      if (seen.has(key)) continue;
      if (!isInFov(center, pose, config)) continue;
      seen.add(key);
      queue.push({ x: nx, y: ny, z: nz });
    }
  }

  return { blocks, visitedCells, truncated };
}

/**
 * Voxel raycast (3D DDA) from eye to target. Transparent cells do not block.
 * The start and target cells are ignored. Used for entity line-of-sight and
 * targeted checks; bulk block perception uses floodVisibleBlocks.
 */
export function hasLineOfSightVoxel(
  eye: Vec3Like,
  target: Vec3Like,
  isOpaque: (x: number, y: number, z: number) => boolean,
): boolean {
  const dir = sub(target, eye);
  let x = Math.floor(eye.x);
  let y = Math.floor(eye.y);
  let z = Math.floor(eye.z);
  const tx = Math.floor(target.x);
  const ty = Math.floor(target.y);
  const tz = Math.floor(target.z);
  if (x === tx && y === ty && z === tz) return true;

  const stepX = Math.sign(dir.x);
  const stepY = Math.sign(dir.y);
  const stepZ = Math.sign(dir.z);

  const tDeltaX = stepX === 0 ? Infinity : Math.abs(1 / dir.x);
  const tDeltaY = stepY === 0 ? Infinity : Math.abs(1 / dir.y);
  const tDeltaZ = stepZ === 0 ? Infinity : Math.abs(1 / dir.z);

  let tMaxX = stepX === 0 ? Infinity : stepX > 0 ? (x + 1 - eye.x) / dir.x : (eye.x - x) / -dir.x;
  let tMaxY = stepY === 0 ? Infinity : stepY > 0 ? (y + 1 - eye.y) / dir.y : (eye.y - y) / -dir.y;
  let tMaxZ = stepZ === 0 ? Infinity : stepZ > 0 ? (z + 1 - eye.z) / dir.z : (eye.z - z) / -dir.z;

  // Guard against degenerate target lying on a cell boundary.
  for (let i = 0; i < 10000; i += 1) {
    let t: number;
    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      t = tMaxX;
      x += stepX;
      tMaxX += tDeltaX;
    } else if (tMaxY <= tMaxZ) {
      t = tMaxY;
      y += stepY;
      tMaxY += tDeltaY;
    } else {
      t = tMaxZ;
      z += stepZ;
      tMaxZ += tDeltaZ;
    }
    if (t > 1 + 1e-9) break;
    if (x === tx && y === ty && z === tz) return true;
    if (isOpaque(x, y, z)) return false;
  }
  return true;
}

/**
 * Ray march using a fixed fine step. Simpler and conservative for tests and
 * for callers that only have a sparse cell oracle.
 */
export function raycastLineOfSight(
  eye: Vec3Like,
  target: Vec3Like,
  isOpaque: (x: number, y: number, z: number) => boolean,
  stepSize = 0.25,
): boolean {
  const dir = sub(target, eye);
  const length = Math.hypot(dir.x, dir.y, dir.z);
  if (length < 1e-6) return true;
  const startCell = floorVec(eye);
  const targetCell = floorVec(target);
  const steps = Math.ceil(length / stepSize);
  for (let i = 1; i < steps; i += 1) {
    const p = add(eye, scale(dir, i / steps));
    const cell = floorVec(p);
    if (cell.x === startCell.x && cell.y === startCell.y && cell.z === startCell.z) continue;
    if (cell.x === targetCell.x && cell.y === targetCell.y && cell.z === targetCell.z) continue;
    if (isOpaque(cell.x, cell.y, cell.z)) return false;
  }
  return true;
}

export function isPointVisible(
  target: Vec3Like,
  pose: ViewPose,
  config: VisibilityConfig,
  isOpaque: (x: number, y: number, z: number) => boolean,
  maxDistance?: number,
): boolean {
  const limit = maxDistance ?? config.entityViewDistance;
  const dist = Math.hypot(target.x - pose.eye.x, target.y - pose.eye.y, target.z - pose.eye.z);
  if (dist > limit) return false;
  if (!isInFov(target, pose, config)) return false;
  return hasLineOfSightVoxel(pose.eye, target, isOpaque);
}
