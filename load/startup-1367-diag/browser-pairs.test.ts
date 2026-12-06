import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canLaunch } from './browser-deadline.ts';
import { budget, pairBudget, schedule } from './browser-matrix.ts';
import { missingPairs, newPairState, visitPair } from './browser-pairs.ts';

const okay = { reads: [], hops: [], failures: [] };
test('reserve is protected before launching the full pair', () => {
  const [pair] = schedule();
  assert.equal(budget.capMs - budget.stopLaunchMs, 300_000);
  assert.equal(canLaunch(budget.stopLaunchMs - pairBudget(pair.row), pair), true);
  assert.equal(canLaunch(budget.stopLaunchMs - pairBudget(pair.row) + 1, pair), false);
  assert.equal(canLaunch(budget.stopLaunchMs, pair), false);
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
