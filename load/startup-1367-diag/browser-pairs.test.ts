import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canLaunch } from './browser-deadline.ts';
import { budget, pairBudget, schedule } from './browser-matrix.ts';
import { missingPairs, newPairState, visitPair, visitScheduledPairs } from './browser-pairs.ts';

const okay = { reads: [], hops: [], failures: [] };
test('reserve is protected before launching the full pair', () => {
  const [pair] = schedule();
  assert.equal(budget.capMs - budget.stopLaunchMs, 300_000);
  assert.equal(canLaunch(budget.stopLaunchMs - pairBudget(pair.row), pair), true);
  assert.equal(canLaunch(budget.stopLaunchMs - pairBudget(pair.row) + 1, pair), false);
  assert.equal(canLaunch(budget.stopLaunchMs, pair), false);
});

test('checkpoints the completed Primary phase when the reserve blocks Secondary', async () => {
  const pairs = schedule();
  const secondary = pairs.findIndex(pair => pair.row.phase === 'secondary');
  const remaining = pairs.slice(secondary - 2, secondary + 1);
  const state = newPairState();
  const signal = new AbortController().signal;
  let elapsed = budget.stopLaunchMs - 3 * pairBudget(remaining[2].row);
  const checkpoints: number[] = [];
  const complete = await visitScheduledPairs(remaining, () => elapsed, async (pair, index) => {
    await visitPair(pair, state, signal, async () => okay, () => {});
    if (index === 1) elapsed = budget.stopLaunchMs - pairBudget(remaining[2].row) + 1;
    return true;
  }, () => checkpoints.push(state.visits.length));

  assert.equal(complete, false);
  assert.deepEqual(checkpoints, [4]);
  assert.equal(state.pairs.length, 2);
  assert.deepEqual(missingPairs(remaining, state.pairs, 'stop-launch-reserve').map(item => item.row), [remaining[2].row.id]);
});

test('preserves complete pairs and writes one interrupted attempt without replacement', async () => {
  const pairs = schedule().slice(0, 3);
  const state = newPairState();
  const stop = new AbortController();
  await visitPair(pairs[0], state, stop.signal, async () => okay, () => {});
  const log = await visitPair(pairs[1], state, stop.signal, async () => {
    stop.abort();
    return { ...okay, failures: ['timed-out'] };
  }, () => {});
  assert.deepEqual(log.attempted, [pairs[1].order[0]]);
  assert.equal(state.visits.length, 3);
  assert.deepEqual(missingPairs(pairs, state.pairs, 'reserve').map(item => [item.state, item.missing, item.reason]), [
    ['incomplete', [pairs[1].order[1]], 'deadline-or-signal'], ['unstarted', pairs[2].order, 'reserve'],
  ]);
});

test('a failed sample does not replace an attempt or skip the other arm after confirmed cleanup', async () => {
  const [pair] = schedule();
  const state = newPairState();
  const log = await visitPair(pair, state, new AbortController().signal, async () => ({ ...okay, failures: ['invalid'] }), () => {});
  assert.deepEqual(log.attempted, pair.order);
  assert.equal(log.reason, null);
  assert.equal(state.visits.length, 2);
});
