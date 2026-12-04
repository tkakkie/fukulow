import { medianOfThree } from './throughput.ts';

export const criterion = {
  runs_per_commit: 3,
  bad_below_fraction_of_good: 0.95,
  multi_step_below_fraction_of_endpoint_drop: 0.60,
} as const;

export type BisectRole = 'endpoint_good' | 'endpoint_bad' | 'search' | 'confirm_parent' | 'confirm_child';
type Classification = 'good' | 'bad';
type InvalidSample = { index: number; reason: string; outcome_classes: unknown[]; log: string };
export type CommitSamples = {
  samples: number[];
  invalid_sample?: InvalidSample;
  harness_error?: { reason: string; index?: number; log?: string };
};
export type BisectStep = CommitSamples & {
  commit: string;
  role: BisectRole;
  median_successes_per_s: number | null;
  fraction_of_good: number | null;
  classification: Classification | null;
};
type SuspectInterval = {
  from: string;
  to: string;
  reason: 'non_monotonic' | 'confirmation_failed' | 'unexplained_endpoint_drop';
};
type Result = {
  outcome: 'stopped' | 'endpoints_do_not_straddle' | 'confirmed' | 'suspect';
  criterion: typeof criterion;
  from: string;
  to: string;
  endpoint_medians: { good: number | null; bad: number | null };
  first_bad_commit: string | null;
  parent: string | null;
  confirmation: {
    parent_median: number | null;
    child_median: number | null;
    reproduces: boolean | null;
    fraction_of_endpoint_drop: number | null;
  };
  non_monotonic: boolean;
  multi_step_suspected: boolean;
  suspect_intervals: SuspectInterval[];
  stop: { commit: string; role: BisectRole; reason: string } | null;
};

export async function searchBisect(commits: readonly string[],
  measure: (commit: string, role: BisectRole) => Promise<CommitSamples>,
  record: (step: BisectStep) => void): Promise<Result> {
  if (commits.length < 2) throw new Error('bisect requires distinct --from and --to commits');
  const last = commits.length - 1;
  const result: Result = {
    outcome: 'stopped', criterion, from: commits[0], to: commits[last],
    endpoint_medians: { good: null, bad: null }, first_bad_commit: null, parent: null,
    confirmation: { parent_median: null, child_median: null, reproduces: null, fraction_of_endpoint_drop: null },
    non_monotonic: false, multi_step_suspected: false, suspect_intervals: [], stop: null,
  };
  const observations: { index: number; classification: Classification }[] = [];
  const suspect = (from: number, to: number, reason: SuspectInterval['reason']) => {
    if (from === to || result.suspect_intervals.some(interval =>
      interval.from === commits[from] && interval.to === commits[to] && interval.reason === reason)) return;
    result.suspect_intervals.push({ from: commits[from], to: commits[to], reason });
  };

  async function measureAt(index: number, role: BisectRole) {
    const commit = commits[index];
    let measurement;
    try {
      measurement = await measure(commit, role);
    } catch (error) {
      result.stop = { commit, role, reason: error instanceof Error ? error.message : String(error) };
      return null;
    }
    if (measurement.invalid_sample) {
      result.stop = { commit, role, reason: measurement.invalid_sample.reason };
      record({ commit, role, ...measurement, median_successes_per_s: null, fraction_of_good: null, classification: null });
      return null;
    }
    const median = medianOfThree(measurement.samples);
    const baseline = result.endpoint_medians.good ?? median;
    const classification = median < baseline * criterion.bad_below_fraction_of_good ? 'bad' : 'good';
    record({ commit, role, ...measurement, median_successes_per_s: median,
      fraction_of_good: median / baseline, classification });
    for (const observed of observations) {
      if (observed.classification === classification) continue;
      const badIndex = classification === 'bad' ? index : observed.index;
      const goodIndex = classification === 'good' ? index : observed.index;
      if (badIndex < goodIndex) {
        result.non_monotonic = true;
        suspect(badIndex, goodIndex, 'non_monotonic');
      }
    }
    observations.push({ index, classification });
    return { median, classification };
  }

  const goodEndpoint = await measureAt(0, 'endpoint_good');
  if (!goodEndpoint) return result;
  result.endpoint_medians.good = goodEndpoint.median;
  const badEndpoint = await measureAt(last, 'endpoint_bad');
  if (!badEndpoint) return result;
  result.endpoint_medians.bad = badEndpoint.median;
  if (badEndpoint.classification !== 'bad') {
    result.outcome = 'endpoints_do_not_straddle';
    result.stop = { commit: commits[last], role: 'endpoint_bad', reason: '--to does not meet the bad threshold' };
    return result;
  }

  let good = 0;
  let bad = last;
  while (bad - good > 1) {
    const middle = good + Math.floor((bad - good) / 2);
    const step = await measureAt(middle, 'search');
    if (!step) return result;
    if (step.classification === 'bad') bad = middle;
    else good = middle;
  }

  result.first_bad_commit = commits[bad];
  result.parent = commits[good];
  const parent = await measureAt(good, 'confirm_parent');
  if (!parent) return result;
  result.confirmation.parent_median = parent.median;
  const child = await measureAt(bad, 'confirm_child');
  if (!child) return result;
  result.confirmation.child_median = child.median;
  result.confirmation.reproduces = parent.classification === 'good' && child.classification === 'bad';
  if (!result.confirmation.reproduces) {
    result.non_monotonic = true;
    suspect(good, bad, 'confirmation_failed');
  }
  const stepFraction = (parent.median - child.median) / (goodEndpoint.median - badEndpoint.median);
  result.confirmation.fraction_of_endpoint_drop = stepFraction;
  if (stepFraction < criterion.multi_step_below_fraction_of_endpoint_drop) {
    result.multi_step_suspected = true;
    suspect(0, good, 'unexplained_endpoint_drop');
    suspect(bad, last, 'unexplained_endpoint_drop');
    // If the endpoints are already adjacent, the discrepancy is between repeats of this pair.
    if (good === 0 && bad === last) suspect(good, bad, 'unexplained_endpoint_drop');
  }
  result.outcome = result.non_monotonic || result.multi_step_suspected ? 'suspect' : 'confirmed';
  return result;
}
