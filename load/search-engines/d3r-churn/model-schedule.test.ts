import assert from 'node:assert/strict';
import { test } from 'node:test';
import { full } from './design.ts';
import { plannedSlot, scheduler, validDispatches } from './model-schedule.ts';

const total = 177_000;
const planUs = (i: number) => plannedSlot(i, total) * 20_000;

async function simulate(stalls: Map<number, number>) {
  let now = 0;
  const schedule = scheduler(0, total, new AbortController().signal, () => now,
    async ms => { now += ms * 1000; });
  const times: number[] = [];
  for (let index = 0; index < total; index++) {
    now += stalls.get(index) ?? 0;
    const slot = await schedule(index);
    if (!slot) break;
    times.push(slot.actualUs);
  }
  return times;
}

test('W2 preserves every planned slot at baseline and catches up after repeated delays', async () => {
  const exact = await simulate(new Map());
  assert.deepEqual(exact, Array.from({length: total}, (_, index) => planUs(index)));
  const delayed = await simulate(new Map([[100, 500_000], [190, 2_000_000], [500, 250_000]]));
  assert.equal(delayed.length, exact.length);
  assert.ok(delayed[100] > exact[100] && delayed[190] > exact[190] && delayed[500] > exact[500]);
  assert.equal(delayed[101] - delayed[100], 17_000);
  assert.deepEqual(delayed.slice(-100), exact.slice(-100));
  assert.ok(validDispatches(delayed, total, total));
});

test('W2 never dispatches early, over 60/s, or after the original window', async () => {
  const recoverable = await simulate(new Map([[total - 100, 150_000]]));
  assert.equal(recoverable.length, total);
  assert.ok(validDispatches(recoverable, total, total));
  const unfinished = await simulate(new Map([[total - 3, 3_000_000]]));
  assert.equal(unfinished.length, total - 3);
  assert.ok(unfinished.at(-1)! < full.modelSeconds * 1_000_000);
  assert.ok(validDispatches(unfinished, total - 3, total));
  assert.equal(validDispatches([0, 19_999], 2, total), false);
  assert.equal(validDispatches([100_000, 116_666], 2, total), false);
  assert.equal(validDispatches([0, 20_000], 1, total), false);
});
