/**
 * @test-for example_chop_log
 * @desc Format reference: mock the observed map so the example skill walks, digs and collects without a server.
 */
export default async function ({ api, expect, run }) {
  api.mock.setResponse('lookAround', { ok: true, summary: 'oak_log x1, nearest 4m ahead', blocks: [], entities: [] });
  api.mock.setResponse('scan', {
    ok: true,
    count: 1,
    results: [{ handle: 'blk_mocklog', name: 'oak_log', distance: 4, direction: 'ahead', confidence: 1 }],
  });
  api.mock.setResponse('collectDrops', { ok: true, reason: null, state_delta: {}, collected: 1 });

  const result = await run({ radius: 8 });
  expect.ok(result, 'example skill succeeds with a visible log');
  expect.equal(result.chopped, 'oak_log', 'reports the chopped block');
  expect.called('goto', 'walks to the log');
  expect.called('dig', 'digs the log');
  expect.calledWith('goto', { target: 'blk_mocklog', range: 1.5 }, 'goto targets the scanned handle');

  api.mock.reset();
  api.mock.setResponse('lookAround', { ok: true, summary: 'nothing notable in view', blocks: [], entities: [] });
  api.mock.setResponse('scan', { ok: true, count: 0, results: [] });
  const empty = await run({ radius: 8 });
  expect.fail(empty, 'no_log_in_view', 'fails cleanly when no log is known');
  expect.notCalled('goto', 'does not move without a target');
}
