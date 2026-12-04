import { criterion, type BisectRole, type CommitSamples } from './bisect-search.ts';
import { medianOfThree } from './throughput.ts';

export const intervalCriterion = {
  runs_per_commit: criterion.runs_per_commit,
  bad_below_fraction_of_segment_start: criterion.bad_below_fraction_of_good,
  confirmation_child_below_fraction_of_parent: criterion.bad_below_fraction_of_good,
  explained_fraction_target: 0.8,
  max_steps: 4,
} as const;

export type IntervalVisit = CommitSamples & {
  visit: number;
  commit: string;
  role: BisectRole;
  baseline_commit: string;
  baseline_median: number | null;
  median_successes_per_s: number | null;
  valid: boolean;
  classification: 'good' | 'bad' | null;
};
type Step = {
  parent: string;
  child: string;
  segment_start: string;
  segment_start_median: number;
  parent_median: number | null;
  child_median: number | null;
  reproduces: boolean | null;
  contribution: number | null;
};
type Result = {
  outcome: 'interval_not_reproduced' | 'explained_target_reached' | 'remaining_segment_does_not_straddle' |
    'step_cap_reached' | 'invalid_sample' | 'harness_error';
  criterion: typeof intervalCriterion;
  from: string;
  to: string;
  endpoint_medians: { start: number | null; end: number | null };
  interval_drop_successes_per_s: number | null;
  steps: Step[];
  cumulative_explained_fraction: number | null;
  unexplained_fraction: number | null;
  unexplained_successes_per_s: number | null;
  stop: { visit: number; commit: string; role: BisectRole; reason: string } | null;
};
type Baseline = { index: number; median: number };

export async function searchInterval(commits: readonly string[],
  measure: (commit: string, role: BisectRole, visit: number) => Promise<CommitSamples>,
  record: (visit: IntervalVisit) => void): Promise<Result> {
  if (commits.length < 2) throw new Error('bisect requires distinct --from and --to commits');
  const last = commits.length - 1;
  const result: Result = {
    outcome: 'harness_error', criterion: intervalCriterion, from: commits[0], to: commits[last],
    endpoint_medians: { start: null, end: null }, interval_drop_successes_per_s: null, steps: [],
    cumulative_explained_fraction: null, unexplained_fraction: null, unexplained_successes_per_s: null, stop: null,
  };
  let visits = 0;

  async function measureAt(index: number, role: BisectRole, baseline?: Baseline) {
    const commit = commits[index];
    const visit = ++visits;
    let measurement: CommitSamples = { samples: [] };
    let median: number | null = null;
    try {
      measurement = await measure(commit, role, visit);
      if (!measurement.invalid_sample && !measurement.harness_error) median = medianOfThree(measurement.samples);
    } catch (error) {
      measurement.harness_error = { reason: error instanceof Error ? error.message : String(error) };
    }
    const baselineMedian = baseline?.median ?? median;
    const threshold = role === 'confirm_child' ? intervalCriterion.confirmation_child_below_fraction_of_parent
      : intervalCriterion.bad_below_fraction_of_segment_start;
    const classification = median === null || baselineMedian === null ? null
      : median < baselineMedian * threshold ? 'bad' : 'good';
    record({ visit, commit, role, ...measurement, baseline_commit: commits[baseline?.index ?? index],
      baseline_median: baselineMedian, median_successes_per_s: median, valid: median !== null, classification });
    const failure = measurement.harness_error ?? measurement.invalid_sample;
    if (failure) {
      result.outcome = measurement.harness_error ? 'harness_error' : 'invalid_sample';
      result.stop = { visit, commit, role, reason: failure.reason };
    }
    return median === null ? null : { index, median, classification };
  }

  const start = await measureAt(0, 'endpoint_good');
  if (!start) return result;
  result.endpoint_medians.start = start.median;
  const end = await measureAt(last, 'endpoint_bad', start);
  if (!end) return result;
  result.endpoint_medians.end = end.median;
  const drop = start.median - end.median;
  result.interval_drop_successes_per_s = drop;
  let explained = 0;
  function recordRemainder() {
    result.cumulative_explained_fraction = drop > 0 ? explained / drop : null;
    result.unexplained_fraction = drop > 0 ? (drop - explained) / drop : null;
    result.unexplained_successes_per_s = drop - explained;
  }
  recordRemainder();
  if (end.classification !== 'bad') {
    result.outcome = 'interval_not_reproduced';
    return result;
  }

  let segment: Baseline = start;
  while (true) {
    let good = segment.index;
    let bad = last;
    while (bad - good > 1) {
      const middle = good + Math.floor((bad - good) / 2);
      const observed = await measureAt(middle, 'search', segment);
      if (!observed) return result;
      if (observed.classification === 'bad') bad = middle;
      else good = middle;
    }

    const step: Step = { parent: commits[good], child: commits[bad],
      segment_start: commits[segment.index], segment_start_median: segment.median,
      parent_median: null, child_median: null, reproduces: null, contribution: null };
    result.steps.push(step);
    const parent = await measureAt(good, 'confirm_parent');
    if (!parent) return result;
    step.parent_median = parent.median;
    const child = await measureAt(bad, 'confirm_child', parent);
    if (!child) return result;
    step.child_median = child.median;
    step.reproduces = child.classification === 'bad';
    const stepDrop = parent.median - child.median;
    step.contribution = stepDrop / drop;
    if (step.reproduces) explained += stepDrop;
    recordRemainder();

    if (explained / drop >= intervalCriterion.explained_fraction_target) {
      result.outcome = 'explained_target_reached';
      return result;
    }
    if (bad === last || end.median >= child.median * intervalCriterion.bad_below_fraction_of_segment_start) {
      result.outcome = 'remaining_segment_does_not_straddle';
      return result;
    }
    if (result.steps.length === intervalCriterion.max_steps) {
      result.outcome = 'step_cap_reached';
      return result;
    }
    segment = child;
  }
}
