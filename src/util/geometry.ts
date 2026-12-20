export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export type DirectionName = 'north' | 'north-east' | 'east' | 'south-east' | 'south' | 'south-west' | 'west' | 'north-west';

export function vec3(x: number, y: number, z: number): Vec3Like {
  return { x, y, z };
}

export function add(a: Vec3Like, b: Vec3Like): Vec3Like {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

export function sub(a: Vec3Like, b: Vec3Like): Vec3Like {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

export function scale(a: Vec3Like, s: number): Vec3Like {
  return { x: a.x * s, y: a.y * s, z: a.z * s };
}

export function dot(a: Vec3Like, b: Vec3Like): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

export function distanceSq(a: Vec3Like, b: Vec3Like): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return dx * dx + dy * dy + dz * dz;
}

export function distance(a: Vec3Like, b: Vec3Like): number {
  return Math.sqrt(distanceSq(a, b));
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function floorVec(v: Vec3Like): Vec3Like {
  return { x: Math.floor(v.x), y: Math.floor(v.y), z: Math.floor(v.z) };
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function roundVec(v: Vec3Like, digits = 2): Vec3Like {
  const p = 10 ** digits;
  return {
    x: Math.round(v.x * p) / p,
    y: Math.round(v.y * p) / p,
    z: Math.round(v.z * p) / p,
  };
}

/** Normalize an angle in degrees to (-180, 180]. */
export function normalizeAngleDeg(deg: number): number {
  let value = deg % 360;
  if (value > 180) value -= 360;
  if (value <= -180) value += 360;
  return value;
}

export function normalizeYaw(yaw: number): number {
  let value = yaw % (Math.PI * 2);
  if (value > Math.PI) value -= Math.PI * 2;
  if (value <= -Math.PI) value += Math.PI * 2;
  return value;
}

/**
 * Minecraft yaw: 0 faces +Z (south), +90deg faces -X (west). Pitch is positive
 * when looking down.
 */
export function directionFromYawPitch(yaw: number, pitch: number): Vec3Like {
  const cosPitch = Math.cos(pitch);
  return {
    x: -Math.sin(yaw) * cosPitch,
    y: -Math.sin(pitch),
    z: Math.cos(yaw) * cosPitch,
  };
}

export function yawPitchTo(from: Vec3Like, to: Vec3Like): { yaw: number; pitch: number } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  const horizontal = Math.hypot(dx, dz);
  return {
    yaw: Math.atan2(-dx, dz),
    pitch: Math.atan2(-dy, horizontal),
  };
}

/**
 * Mineflayer stores bot.entity.yaw/pitch differently from Minecraft's own
 * angles: yaw 0 faces north (-Z) and pitch is positive up. The helpers here,
 * visibility and the status profile use Minecraft angles: yaw 0 faces south
 * (+Z) and pitch is positive down. Convert only at the Mineflayer boundary.
 * The formula is the same in both directions.
 */
export function fromBotAngles(yaw: number, pitch: number): { yaw: number; pitch: number } {
  return { yaw: normalizeYaw(Math.PI - yaw), pitch: -pitch };
}

export function toBotAngles(yaw: number, pitch: number): { yaw: number; pitch: number } {
  return { yaw: normalizeYaw(Math.PI - yaw), pitch: -pitch };
}

export function compassFromYaw(yaw: number): DirectionName {
  // yaw 0 -> south, yaw 90 -> west, yaw 180/-180 -> north, yaw -90 -> east.
  const deg = ((normalizeAngleDeg((yaw * 180) / Math.PI) % 360) + 360) % 360;
  const names: DirectionName[] = [
    'south', 'south-west', 'west', 'north-west',
    'north', 'north-east', 'east', 'south-east',
  ];
  return names[Math.round(deg / 45) % 8];
}

/**
 * Relative bearing in degrees clockwise from straight ahead: 0 ahead, 90
 * right, 180 behind, 270 left.
 */
export function relativeBearingDeg(yaw: number, dx: number, dz: number): number {
  const faceX = -Math.sin(yaw);
  const faceZ = Math.cos(yaw);
  const rightX = -Math.cos(yaw);
  const rightZ = -Math.sin(yaw);
  const ahead = dx * faceX + dz * faceZ;
  const right = dx * rightX + dz * rightZ;
  const deg = (Math.atan2(right, ahead) * 180) / Math.PI;
  return ((deg % 360) + 360) % 360;
}

export function bearingLabel(bearing: number): string {
  const normalized = ((bearing % 360) + 360) % 360;
  const labels = [
    'ahead', 'ahead-right', 'right', 'behind-right',
    'behind', 'behind-left', 'left', 'ahead-left',
  ];
  return labels[Math.round(normalized / 45) % 8];
}

export interface RelativePosition {
  distance: number;
  bearing_deg: number;
  direction: string;
  up: number;
}

/** Egocentric description from a viewer at (eye, yaw) to a target point. */
export function relativeTo(eye: Vec3Like, yaw: number, target: Vec3Like): RelativePosition {
  const dx = target.x - eye.x;
  const dy = target.y - eye.y;
  const dz = target.z - eye.z;
  const bearing = relativeBearingDeg(yaw, dx, dz);
  return {
    distance: Math.round(Math.hypot(dx, dy, dz) * 10) / 10,
    bearing_deg: Math.round(bearing),
    direction: bearingLabel(bearing),
    up: Math.round(dy * 10) / 10,
  };
}

export function describeRelative(rel: RelativePosition): string {
  const vertical = rel.up > 0.6 ? ` +${Math.round(rel.up)} up` : rel.up < -0.6 ? ` ${Math.round(rel.up)} down` : '';
  return `${rel.distance}m ${rel.direction}${vertical}`;
}

export function isFiniteVec(v: unknown): v is Vec3Like {
  if (!v || typeof v !== 'object') return false;
  const p = v as Record<string, unknown>;
  return (
    typeof p.x === 'number' && Number.isFinite(p.x) &&
    typeof p.y === 'number' && Number.isFinite(p.y) &&
    typeof p.z === 'number' && Number.isFinite(p.z)
  );
}

export function positionKey(pos: Vec3Like, dimension = ''): string {
  return `${dimension}:${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

export function parsePositionKey(key: string): { dimension?: string; x: number; y: number; z: number } | null {
  const match = /^(?:([^:]+):)?(-?\d+),(-?\d+),(-?\d+)$/.exec(key.trim());
  if (!match) return null;
  const result: { dimension?: string; x: number; y: number; z: number } = {
    x: Number(match[2]),
    y: Number(match[3]),
    z: Number(match[4]),
  };
  if (match[1]) result.dimension = match[1];
  return result;
}
