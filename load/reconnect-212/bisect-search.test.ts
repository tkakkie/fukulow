import assert from 'node:assert/strict';
import test from 'node:test';
import { searchBisect, type BisectStep, type CommitSamples } from './bisect-search.ts';

async function search(rates: number[], confirmation: number[] = [], invalidAt?: number) {
  const commits = rates.map((_, index) => `commit-${index}`);
  const rows: BisectStep[] = [];
  const calls: string[] = [];
  const result = await searchBisect(commits, async (commit, role): Promise<CommitSamples> => {
    calls.push(`${role}:${commit}`);
    const index = commits.indexOf(commit);
    if (index === invalidAt) {
      return { samples: [90], invalid_sample: { index: 2, reason: 'incomplete sample', log: 'invalid.log',
        outcome_classes: [{ unexplained_abnormal: { total: 1 } }] } };
    }
    const median = (role.startsWith('confirm') ? confirmation.shift() : undefined) ?? rates[index];
    return { samples: [median + 2, median - 1, median] };
  }, step => rows.push(step));
  return { result, rows, calls };
}

test('reconnect binary search finds and confirms a single step', async () => {
  const { result, rows, calls } = await search([100, 100, 100, 90, 90, 90]);
  assert.deepEqual(calls, ['endpoint_good:commit-0', 'endpoint_bad:commit-5', 'search:commit-2', 'search:commit-3',
    'confirm_parent:commit-2', 'confirm_child:commit-3']);
  assert.deepEqual(rows.map(row => row.median_successes_per_s), [100, 90, 100, 90, 100, 90]);
  assert.deepEqual(rows.map(row => row.fraction_of_good), [1, 0.9, 1, 0.9, 1, 0.9]);
  assert.equal(result.outcome, 'confirmed');
  assert.equal(result.first_bad_commit, 'commit-3');
  assert.equal(result.parent, 'commit-2');
  assert.deepEqual(result.confirmation, { parent_median: 100, child_median: 90, reproduces: true,
    fraction_of_endpoint_drop: 1 });
  assert.equal(result.non_monotonic, false);
  assert.equal(result.multi_step_suspected, false);
  assert.deepEqual(result.suspect_intervals, []);
});

test('reconnect binary search stops when the endpoints do not straddle the strict threshold', async () => {
  const { result, rows } = await search([100, 80, 95]);
  assert.equal(result.outcome, 'endpoints_do_not_straddle');
  assert.deepEqual(result.endpoint_medians, { good: 100, bad: 95 });
  assert.equal(result.first_bad_commit, null);
  assert.deepEqual(rows.map(row => row.classification), ['good', 'good']);
  assert.deepEqual(rows.map(row => row.role), ['endpoint_good', 'endpoint_bad']);
});

test('reconnect binary search flags confirmation that does not reproduce the threshold crossing', async () => {
  const { result, rows } = await search([100, 100, 90, 90], [106, 96]);
  assert.equal(rows.at(-1)?.classification, 'good');
  assert.equal(result.outcome, 'suspect');
  assert.equal(result.confirmation.reproduces, false);
  assert.equal(result.non_monotonic, true);
  assert.deepEqual(result.suspect_intervals, [{ from: 'commit-1', to: 'commit-2', reason: 'confirmation_failed' }]);
  assert.equal(rows.length, 6);
});

test('reconnect binary search records a bad commit followed by a measured good commit', async () => {
  const { result, rows } = await search([100, 100, 90, 90], [94, 96]);
  assert.deepEqual(rows.slice(-2).map(row => row.classification), ['bad', 'good']);
  assert.equal(result.non_monotonic, true);
  assert.ok(result.suspect_intervals.some(interval =>
    interval.from === 'commit-1' && interval.to === 'commit-2' && interval.reason === 'non_monotonic'));
  assert.equal(rows.length, 6);
});

test('reconnect binary search flags a confirmed step explaining less than 60 percent of the endpoint drop', async () => {
  const { result, rows } = await search([100, 97, 93, 80]);
  assert.equal(result.outcome, 'suspect');
  assert.equal(result.confirmation.reproduces, true);
  assert.equal(result.confirmation.fraction_of_endpoint_drop, 0.2);
  assert.equal(result.non_monotonic, false);
  assert.equal(result.multi_step_suspected, true);
  assert.deepEqual(result.suspect_intervals, [
    { from: 'commit-0', to: 'commit-1', reason: 'unexplained_endpoint_drop' },
    { from: 'commit-2', to: 'commit-3', reason: 'unexplained_endpoint_drop' },
  ]);
  assert.equal(rows.length, 6);
  const exactlySixty = await search([100, 97, 85, 80]);
  assert.equal(exactlySixty.result.confirmation.fraction_of_endpoint_drop, 0.6);
  assert.equal(exactlySixty.result.multi_step_suspected, false);
});

test('reconnect binary search records the invalid search sample and never measures it again', async () => {
  const { result, rows, calls } = await search([100, 98, 90, 90], [], 1);
  assert.equal(result.outcome, 'stopped');
  assert.deepEqual(result.stop, { commit: 'commit-1', role: 'search', reason: 'incomplete sample' });
  assert.deepEqual(calls, ['endpoint_good:commit-0', 'endpoint_bad:commit-3', 'search:commit-1']);
  assert.equal(rows.at(-1)?.median_successes_per_s, null);
  assert.deepEqual(rows.at(-1)?.invalid_sample?.outcome_classes, [{ unexplained_abnormal: { total: 1 } }]);
});

test('reconnect binary search uses logarithmically many measured visits', async () => {
  const rates = Array.from({ length: 701 }, (_, index) => index < 543 ? 100 : 90);
  const { result, calls } = await search(rates);
  assert.equal(result.first_bad_commit, 'commit-543');
  assert.ok(calls.length <= 4 + Math.ceil(Math.log2(rates.length - 1)), calls.join(', '));
});
