import assert from 'node:assert/strict';
import test from 'node:test';
import { intervalCriterion, searchInterval, type IntervalVisit } from './bisect-interval.ts';
import type { BisectRole, CommitSamples } from './bisect-search.ts';

async function search(rates: number[], confirmations: Record<string, number> = {},
  failure?: (commit: string, role: BisectRole) => CommitSamples | undefined) {
  const commits = rates.map((_, index) => `commit-${index}`);
  const rows: IntervalVisit[] = [];
  const result = await searchInterval(commits, async (commit, role) => {
    const failed = failure?.(commit, role);
    if (failed) return failed;
    const median = confirmations[`${role}:${commit}`] ?? rates[commits.indexOf(commit)];
    return { samples: [median + 2, median - 1, median] };
  }, row => rows.push(row));
  return { result, rows };
}

test('interval search restarts at the fresh child median and uses the original interval drop for every contribution', async () => {
  const { result, rows } = await search([100, 100, 89, 88, 80, 80], {
    'confirm_parent:commit-1': 101, 'confirm_child:commit-2': 92,
    'confirm_parent:commit-3': 88, 'confirm_child:commit-4': 80,
  });
  assert.deepEqual(result.endpoint_medians, { start: 100, end: 80 });
  assert.deepEqual(result.criterion, intervalCriterion);
  assert.equal(result.interval_drop_successes_per_s, 20);
  assert.deepEqual(result.steps, [
    { parent: 'commit-1', child: 'commit-2', segment_start: 'commit-0', segment_start_median: 100,
      parent_median: 101, child_median: 92, reproduces: true, contribution: 0.45 },
    { parent: 'commit-3', child: 'commit-4', segment_start: 'commit-2', segment_start_median: 92,
      parent_median: 88, child_median: 80, reproduces: true, contribution: 0.4 },
  ]);
  assert.equal(result.outcome, 'explained_target_reached');
  assert.equal(result.cumulative_explained_fraction, 0.85);
  assert.equal(result.unexplained_fraction, 0.15);
  assert.equal(result.unexplained_successes_per_s, 3);
  assert.deepEqual(rows.filter(row => row.commit === 'commit-2').map(row => [row.role, row.samples, row.baseline_median]), [
    ['search', [91, 88, 89], 100], ['confirm_child', [94, 91, 92], 101],
  ]);
  const restart = rows.find(row => row.role === 'search' && row.commit === 'commit-3');
  assert.equal(restart?.baseline_median, 92);
  assert.equal(restart?.baseline_commit, 'commit-2');
  assert.deepEqual(rows.map(row => row.visit), rows.map((_, index) => index + 1));
});

test('a child at exactly 95 percent of its fresh parent earns no credit and search continues', async () => {
  const { result } = await search([100, 90, 75, 75], { 'confirm_parent:commit-0': 100, 'confirm_child:commit-1': 95 });
  assert.deepEqual(result.steps.map(({ reproduces, contribution }) => [reproduces, contribution]), [[false, 0.2], [true, 0.6]]);
  assert.equal(result.outcome, 'remaining_segment_does_not_straddle');
  assert.equal(result.cumulative_explained_fraction, 0.6);
  assert.equal(result.unexplained_successes_per_s, 10);
});

test('reaching exactly 80 percent stops despite a straddling remainder', async () => {
  const { result } = await search([100, 80, 75]);
  assert.equal(75 < 80 * 0.95, true);
  assert.equal(result.outcome, 'explained_target_reached');
  assert.equal(result.cumulative_explained_fraction, 0.8);
  assert.equal(result.steps.length, 1);
  assert.equal(result.unexplained_successes_per_s, 5);
});

test('the remainder at exactly 95 percent of the fresh child stops below the explained target', async () => {
  const { result } = await search([110, 100, 95]);
  assert.equal(result.outcome, 'remaining_segment_does_not_straddle');
  assert.equal(result.steps.length, 1);
  assert.equal(result.unexplained_successes_per_s, 5);
});

test('a candidate at the endpoint leaves no remainder to search even if its confirmation differs from the endpoint sample', async () => {
  const { result } = await search([100, 80], { 'confirm_child:commit-1': 90 });
  assert.equal(result.outcome, 'remaining_segment_does_not_straddle');
  assert.equal(result.steps.length, 1);
  assert.equal(result.unexplained_successes_per_s, 10);
});

test('the four-step cap counts candidates with failed confirmation', async () => {
  const { result, rows } = await search([100, 90, 80, 70, 60, 20], { 'confirm_parent:commit-0': 91 });
  assert.equal(result.outcome, 'step_cap_reached');
  assert.equal(result.steps.length, 4);
  assert.equal(result.steps[0].reproduces, false);
  assert.equal(result.cumulative_explained_fraction, 0.375);
  assert.equal(result.unexplained_fraction, 0.625);
  assert.ok(!rows.some(row => row.role === 'confirm_child' && row.commit === 'commit-5'));
});

test('fresh endpoints at exactly 95 percent produce interval_not_reproduced without searching', async () => {
  const { result, rows } = await search([100, 70, 95]);
  assert.equal(result.outcome, 'interval_not_reproduced');
  assert.deepEqual(result.steps, []);
  assert.equal(result.cumulative_explained_fraction, 0);
  assert.equal(result.unexplained_fraction, 1);
  assert.equal(result.unexplained_successes_per_s, 5);
  assert.deepEqual(rows.map(row => row.role), ['endpoint_good', 'endpoint_bad']);
});

test('an interval speedup records a signed remainder without dividing by a nonpositive drop', async () => {
  const { result } = await search([100, 103]);
  assert.equal(result.outcome, 'interval_not_reproduced');
  assert.equal(result.cumulative_explained_fraction, null);
  assert.equal(result.unexplained_fraction, null);
  assert.equal(result.unexplained_successes_per_s, -3);
});

test('over-explanation preserves a signed remainder', async () => {
  const { result } = await search([100, 90], { 'confirm_parent:commit-0': 102, 'confirm_child:commit-1': 88 });
  assert.equal(result.cumulative_explained_fraction, 1.4);
  assert.equal(result.unexplained_fraction, -0.4);
  assert.equal(result.unexplained_successes_per_s, -4);
});

test('an invalid confirmation stops the interval and preserves its partial samples and prior evidence', async () => {
  const invalid = { index: 2, reason: 'incomplete sample', log: 'invalid.log', outcome_classes: [{ abnormal: 1 }] };
  const { result, rows } = await search([100, 90, 70, 60], {}, (commit, role) =>
    commit === 'commit-2' && role === 'confirm_child' ? { samples: [70], invalid_sample: invalid } : undefined);
  assert.equal(result.outcome, 'invalid_sample');
  assert.equal(result.steps[0].contribution, 0.25);
  assert.equal(result.steps[1].reproduces, null);
  assert.equal(result.unexplained_successes_per_s, 30);
  const last = rows.at(-1);
  assert.deepEqual(last?.samples, [70]);
  assert.equal(last?.valid, false);
  assert.deepEqual(last?.invalid_sample, invalid);
  assert.deepEqual(result.stop, { visit: last?.visit, commit: 'commit-2', role: 'confirm_child', reason: invalid.reason });
});

test('a failed measurement setup is a harness error with its own visit record', async () => {
  const error = { index: 1, reason: 'cargo exited with 101', log: 'build.log' };
  const { result, rows } = await search([100, 90], {}, (_commit, role) =>
    role === 'endpoint_bad' ? { samples: [], harness_error: error } : undefined);
  assert.equal(result.outcome, 'harness_error');
  assert.equal(result.interval_drop_successes_per_s, null);
  assert.deepEqual(rows.at(-1)?.harness_error, error);
  assert.equal(rows.at(-1)?.valid, false);
});
