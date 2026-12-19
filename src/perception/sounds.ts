import { bearingLabel, relativeBearingDeg, type Vec3Like } from '../util/geometry.js';

export interface InterpretedSound {
  heard: string;
  mob: string;
  bearing_deg: number;
  direction: string;
  proximity: 'near' | 'mid' | 'far';
  text: string;
}

const HOSTILE_SOUND_ALIASES: Array<[RegExp, string]> = [
  [/zombified_piglin|zombie_villager|zombie|husk|drowned/, 'zombie'],
  [/wither_skeleton|skeleton|stray|bogged/, 'skeleton'],
  [/creeper/, 'creeper'],
  [/cave_spider|spider/, 'spider'],
  [/enderman/, 'enderman'],
  [/witch/, 'witch'],
  [/blaze/, 'blaze'],
  [/ghast/, 'ghast'],
  [/magma_cube|slime/, 'slime'],
  [/phantom/, 'phantom'],
  [/elder_guardian|guardian/, 'guardian'],
  [/wither/, 'wither'],
  [/warden/, 'warden'],
  [/ravager|pillager|vindicator|evoker|illusioner|vex/, 'illager'],
  [/piglin_brute|piglin/, 'piglin'],
  [/zoglin|hoglin/, 'hoglin'],
  [/silverfish|endermite/, 'silverfish'],
  [/breeze/, 'breeze'],
  [/creaking/, 'creaking'],
];

export function classifyHostileSound(soundName: string): string | null {
  const name = soundName.toLowerCase().replace(/^minecraft:/, '').replace(/^mob\./, 'entity.');
  if (!name.startsWith('entity.')) return null;
  const entityPart = name.split('.')[1] ?? '';
  if (!entityPart) return null;
  for (const [pattern, label] of HOSTILE_SOUND_ALIASES) {
    if (pattern.test(entityPart)) return label;
  }
  return null;
}

export function proximityFromDistance(distance: number): 'near' | 'mid' | 'far' {
  if (distance <= 8) return 'near';
  if (distance <= 20) return 'mid';
  return 'far';
}

/**
 * Convert a heard sound packet into a human-like directional event. The exact
 * source position is never returned; only relative bearing and a coarse range.
 */
export function interpretSound(
  soundName: string,
  source: Vec3Like,
  listener: { position: Vec3Like; yaw: number },
  volume: number,
  hearingDistance = 32,
): InterpretedSound | null {
  if (!(volume > 0.02)) return null;
  const mob = classifyHostileSound(soundName);
  if (!mob) return null;
  const dx = source.x - listener.position.x;
  const dz = source.z - listener.position.z;
  const dy = source.y - listener.position.y;
  const horizontal = Math.hypot(dx, dz);
  const distance = Math.hypot(horizontal, dy);
  if (distance > hearingDistance * Math.max(1, Math.min(volume, 2))) return null;
  const rawBearing = relativeBearingDeg(listener.yaw, dx, dz);
  const bearing = Math.round(rawBearing / 5) * 5 % 360;
  const proximity = proximityFromDistance(distance);
  return {
    heard: mob,
    mob,
    bearing_deg: bearing,
    direction: bearingLabel(bearing),
    proximity,
    text: `heard ${mob}, bearing ~${bearing}°, ${proximity}`,
  };
}
