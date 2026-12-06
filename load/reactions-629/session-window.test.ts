import assert from 'node:assert/strict';
import test from 'node:test';
import { assertSessionWindow, nextSessionWindow } from './session-window.ts';

function fakeClock() {
  let now = 0;
  return { now: () => now, delay: async (ms: number) => { now += ms; } };
}

test('opens after the Session worker can finish and closes before its next tick', async () => {
  const clock = fakeClock();
  const window = await nextSessionWindow(() => clock.now() >= 10_000 ? 4 : 3, clock);
  assert.deepEqual(window, { observedAt: 10_000, openAt: 15_000, closeAt: 34_750, calls: 4 });
  assert.throws(() => assertSessionWindow(window, 14_999), /crossed/);
  assert.doesNotThrow(() => assertSessionWindow(window, 15_000));
  assert.doesNotThrow(() => assertSessionWindow(window, 34_749));
  assert.throws(() => assertSessionWindow(window, 34_750), /crossed/);
});

test('rejects missing, skipped and reset Session recheck counters before timing', async () => {
  await assert.rejects(nextSessionWindow(() => 1, fakeClock()), /Did not observe/);
  for (const next of [0, 3]) {
    const clock = fakeClock();
    await assert.rejects(nextSessionWindow(() => clock.now() === 0 ? 1 : next, clock), /Cannot identify/);
  }
});
