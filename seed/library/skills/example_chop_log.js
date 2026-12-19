/**
 * @skill example_chop_log
 * @desc Format reference: find one observed tree log in front of the bot, walk to it, dig it, and pick up drops.
 * @params {"radius":8}
 * @uses look_around, scan, goto, dig, collect_drops
 * @interrupts hostile_in_view, health_low
 */
export default async function (api, params = {}) {
  const radius = Number(params.radius ?? 8);
  await api.guard.check();

  const scene = await api.lookAround();
  if (!scene.ok) return api.result.fail(scene.reason ?? 'look_failed');

  // scan() only reads the observed map. Looking around first is what puts a
  // tree into that map.
  const found = await api.scan('log', radius);
  const target = Array.isArray(found.results) ? found.results[0] : null;
  if (!target) {
    return api.result.fail('no_log_in_view', { suggest: 'Look around for a tree first.' });
  }

  const walk = await api.goto(target.handle, 1.5);
  if (!walk.ok) return api.result.fail(walk.reason ?? 'goto_failed', { suggest: 'Try a closer tree or clear a path.' });

  const dug = await api.dig(target.handle);
  if (!dug.ok) return api.result.fail(dug.reason ?? 'dig_failed', { suggest: 'Check reach and line of sight, then look again.' });

  const picked = await api.collectDrops({ radius: 6 });
  if (!picked.ok) return api.result.fail(picked.reason ?? 'collect_failed');

  return api.result.ok({ chopped: target.name, handle: target.handle, collected: picked.collected });
}
