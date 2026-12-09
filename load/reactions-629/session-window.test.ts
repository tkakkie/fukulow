import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { config } from './config.ts';
import { assertSessionWindow, nextSessionWindow, waitForSessionWindow } from './session-window.ts';

function fakeClock() {
  let now = 0;
  return { now: () => now, delay: async (ms: number) => { now += ms; } };
}

function mockTimeouts(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Propagate the timer mock to the named timers/promises import.
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
}

test('opens after the Session worker can finish and closes before its next tick', async () => {
  const clock = fakeClock();
  const window = await nextSessionWindow(() => clock.now() >= 10_000 ? 4 : 3, undefined, clock);
  assert.deepEqual(window, { observedAt: 10_000, openAt: 15_000, closeAt: 34_750, calls: 4 });
  assert.throws(() => assertSessionWindow(window, 14_999), /crossed/);
  assert.doesNotThrow(() => assertSessionWindow(window, 15_000));
  assert.doesNotThrow(() => assertSessionWindow(window, 34_749));
  assert.throws(() => assertSessionWindow(window, 34_750), /crossed/);
});

test('rejects missing, skipped and reset Session recheck counters before timing', async () => {
  await assert.rejects(nextSessionWindow(() => 1, undefined, fakeClock()), /Did not observe/);
  for (const next of [0, 3]) {
    const clock = fakeClock();
    await assert.rejects(nextSessionWindow(() => clock.now() === 0 ? 1 : next, undefined, clock), /Cannot identify/);
  }
});

test('waits again when the timer fires before the Session window opens', async t => {
  let now = 10;
  t.mock.method(performance, 'now', () => now);
  mockTimeouts(t);
  const waiting = waitForSessionWindow({ observedAt: 0, openAt: 15.5, closeAt: 20, calls: 4 }).then(() => now);
  void waiting.catch(() => {});

  // Let the rounded timer expire while the monotonic clock is still short of openAt.
  now = 15.25;
  t.mock.timers.tick(6);
  await setImmediate();
  now = 15.5;
  t.mock.timers.tick(1);

  assert.equal(await waiting, 15.5);
});

test('aborts a pending Session recheck poll before another counter read', async t => {
  mockTimeouts(t);
  t.mock.method(performance, 'now', () => 0);
  const controller = new AbortController();
  let reads = 0;
  const rejected = assert.rejects(nextSessionWindow(() => ++reads, controller.signal), { name: 'AbortError' });

  controller.abort();
  t.mock.timers.tick(config.replay.websocketSchedule.recheckPollMs);

  await rejected;
  assert.equal(reads, 1);
});
