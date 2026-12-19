/**
 * @lib common
 * @desc Trusted helper module. It resolves before any library/lib/common.js, so agent code cannot shadow it.
 */

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function distance(a, b) {
  const dx = Number(a.x) - Number(b.x);
  const dy = Number(a.y) - Number(b.y);
  const dz = Number(a.z) - Number(b.z);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** Total count of an item in an inventory() result, or 0. */
export function itemCount(inventory, name) {
  if (!inventory || !Array.isArray(inventory.items)) return 0;
  const entry = inventory.items.find((item) => item.name === name);
  return entry ? Number(entry.count) || 0 : 0;
}

/** First result of a scan() result, or null. */
export function firstScanResult(scan) {
  return scan && Array.isArray(scan.results) && scan.results.length > 0 ? scan.results[0] : null;
}

/** Pick the nearest entry from a look_around() entity list, optionally filtered by kind. */
export function nearestEntity(scene, kind) {
  if (!scene || !Array.isArray(scene.entities)) return null;
  const list = kind ? scene.entities.filter((entity) => entity.kind === kind) : scene.entities;
  return list.length > 0 ? list[0] : null;
}
