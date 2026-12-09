import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matrix, schedule, validateSchedule } from './browser-matrix.ts';

test('exact arm, phase, mode, route and profile totals', () => {
  const pairs = schedule();
  const counts = validateSchedule(pairs);
  assert.equal(pairs.length, 336);
  assert.equal(counts.totalNavigations, 270);
  assert.equal(counts.preflightSets, 12);
  assert.deepEqual(matrix.map(row => [row.phase, row.id, row.warmups, row.samples]), [
    ['primary', 'opening-full', 0, 15],
    ...['direct', 'proxy', 'headers', 'encoding', 'fresh-h2', 'fresh-agent', 'offsets', 'matched'].map(id => ['primary', id, 3, 20]),
    ...['script', 'prime-close', 'prime-drain'].map(id => ['primary', id, 2, 10]),
    ...['channel-c-full', 'root-u-full', 'root-c-full', 'channel-c-script'].map(id => ['secondary', id, 2, 10]),
    ['secondary', 'paced', 3, 20], ['late', 'late-full', 2, 8], ['late', 'late-screenshots-off', 2, 8],
    ['late', 'late-matched', 2, 8],
  ]);
});

test('seed fixes the first arm and base order with alternating round and pair directions', () => {
  const pairs = schedule(39);
  assert.deepEqual(pairs, schedule(39));
  assert.notDeepEqual(pairs, schedule(44));
  assert.equal(pairs[0].row.id, 'opening-full');
  assert.equal(pairs[0].warmup, false);
  const ids = (round: number) => pairs.filter(pair => pair.row.phase === 'primary' && pair.round === round).map(pair => pair.row.id);
  assert.deepEqual(ids(0), ids(1).reverse());
  assert.deepEqual(ids(1), ids(2).reverse());
  assert.deepEqual(ids(3), ids(4).reverse());
  assert.equal(new Set(ids(0)).size, ids(0).length);
  validateSchedule(pairs);
});
