import { compareLocks, type reviewLocks } from './c-lock-review.ts';
import { comparePlans, requireAnalyzedPlan, tempIo } from './c-plan-review.ts';
import type { Plan } from './plans.ts';

export interface MatchReview {
  warnings: string[];
  missingProof: string[];
  temp: string[];
}
export const emptyReview = (): MatchReview => ({ warnings: [], missingProof: [], temp: [] });

export function reviewPlanSeries(review: MatchReview, cell: string, eager: Plan[][], candidate: Plan[][], expected: number) {
  if (![eager, candidate].every(arm => Array.isArray(arm) && arm.length === expected &&
    [...arm].every(sample => Array.isArray(sample) && sample.length === 1))) throw new Error(`partial plan series for ${cell}`);
  for (let sample = 0; sample < expected; sample++) {
    reviewPlan(review, `${cell}/${sample + 1}`, requireAnalyzedPlan(eager[sample][0], cell),
      requireAnalyzedPlan(candidate[sample][0], cell));
  }
}

export function reviewPlan(review: MatchReview, cell: string, eager?: Plan, candidate?: Plan) {
  if (eager && tempIo(eager)) review.temp.push(`Eager ${cell}`);
  if (candidate && tempIo(candidate)) review.temp.push(`C ${cell}`);
  if (candidate) review.warnings.push(...comparePlans(eager, candidate).map(w =>
    `${cell}: ${w.kind} at ${w.node} (${w.work} visits, severity ${w.severity})`));
}

export function reviewLockPair(review: MatchReview, cell: string,
    eager: ReturnType<typeof reviewLocks>, candidate: ReturnType<typeof reviewLocks>,
    eagerHold = { upper: Infinity }, candidateHold = { lower: 0 }) {
  review.warnings.push(...compareLocks(eager, candidate, eagerHold, candidateHold).map(w => `${cell}: ${w}`));
  for (const [arm, v] of [['Eager', eager], ['C', candidate]] as const) {
    review.missingProof.push(...v.missingProof.map(reason => `${cell}/${arm}: ${reason}`));
  }
}
