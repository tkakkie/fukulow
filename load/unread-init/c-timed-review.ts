import type { cTrial } from './c-trial.ts';
import type { CPoint } from './c-fixture.ts';
import type { measureLifecycle } from './c-lifecycle.ts';
import { emptyReview, reviewLockPair, reviewPlan, reviewPlanSeries } from './c-match-review.ts';
import { cReadCells } from './c-reads.ts';
import { requireReadSeries } from './c-read-validity.ts';
import type { Plan } from './plans.ts';
import { isDeepStrictEqual } from 'node:util';

type Trial = Awaited<ReturnType<typeof cTrial>>;
type Lifecycle = Awaited<ReturnType<typeof measureLifecycle>>;
export type CapturedTrial = { trial: Trial; lifecycle?: Lifecycle };

export function reviewTimedPair(point: CPoint, eager: CapturedTrial, candidate: CapturedTrial, repetitions: number) {
  const review = emptyReview();
  if (!isDeepStrictEqual(eager.trial.bindings, candidate.trial.bindings)) throw new Error('unmatched timed read bindings');
  const ids = cReadCells(point);
  for (const { trial } of [eager, candidate]) requireReadSeries(ids, trial.reads, r => r.cell, r => r.plans, repetitions);
  for (const [i, cell] of ids.entries()) {
    reviewPlanSeries(review, cell, eager.trial.reads[i].plans, candidate.trial.reads[i].plans, repetitions);
  }
  const statements = point.operation === 'regrant' ? 2 : 1;
  reviewPlanSeries(review, 'single writer', eager.trial.access.plans.map(p => [p]), candidate.trial.access.plans.map(p => [p]), statements);
  reviewPlanSeries(review, 'ten-Channel writer', eager.trial.multi.plans ?? [], candidate.trial.multi.plans ?? [], statements);
  reviewLockPair(review, 'single writer', eager.trial.singleLocks, candidate.trial.singleLocks, eager.trial.holdMs, candidate.trial.holdMs);
  reviewLockPair(review, 'ten-Channel writer', eager.trial.tenLocks, candidate.trial.tenLocks);
  for (const [arm, { trial, lifecycle }] of [['Eager', eager], ['C', candidate]] as const) {
    const check = (label: string, io?: { tempFiles?: number; tempBytes?: number }) => {
      if (!io) throw new Error(`missing ${label} buffer/temp I/O window`);
      if (io.tempFiles || io.tempBytes) review.temp.push(`${arm} ${label} window`);
    };
    check('access', trial.access.bufferWindow);
    check('ten-Channel writer', trial.multi.writerEvidence.databaseIo);
    if (lifecycle) {
      check('lifecycle access', lifecycle.access.bufferWindow);
      check('lifecycle marks', lifecycle.marks.databaseIo);
      check('cohort loss', lifecycle.loss.databaseIo);
      for (const [i, step] of lifecycle.gc.steps.entries()) check(`GC ${i + 1}`, step.databaseIo);
      check('VACUUM', lifecycle.vacuum.databaseIo);
    }
  }
  const a = eager.lifecycle;
  const b = candidate.lifecycle;
  if (point.lifecycle && (!a || !b)) throw new Error('missing lifecycle evidence for matched review');
  if (a && b) {
    reviewPlanSeries(review, 'lifecycle access', a.access.plans.map(p => [p]), b.access.plans.map(p => [p]), statements);
    reviewPlanSeries(review, 'cohort loss', a.loss.result.plans as Plan[][], b.loss.result.plans as Plan[][], 1);
    if (a.marks.result.plans.length !== point.members || b.marks.result.plans.length !== point.members) {
      throw new Error('missing or partial lifecycle mark writer plans');
    }
    for (let i = 0; i < point.members; i++) {
      reviewPlanSeries(review, `lifecycle mark ${i + 1}`, a.marks.result.plans[i] as Plan[][], b.marks.result.plans[i] as Plan[][], 3);
    }
    const ap = a.nested.visits;
    const bp = b.nested.visits;
    for (const key of new Set([...Object.keys(ap), ...Object.keys(bp)])) reviewPlan(review, `nested GC/${key}`, ap[key], bp[key]);
    reviewLockPair(review, 'lifecycle access', a.locks.access, b.locks.access, a.access.holdMs, b.access.holdMs);
    reviewLockPair(review, 'lifecycle GC', a.locks.gc, b.locks.gc);
    if (a.gc.steps.length !== a.gc.budget || b.gc.steps.length !== a.gc.budget || b.gc.budget !== a.gc.budget) {
      throw new Error('missing, partial or unmatched GC visits');
    }
    for (const [i, step] of a.gc.steps.entries()) {
      if (i !== 0 && i !== a.gc.budget - 1) continue;
      const first = 'probes' in step.result ? step.result.probes : undefined;
      const matched = b.gc.steps[i].result;
      const second = 'probes' in matched ? matched.probes : undefined;
      if (!first || !second) throw new Error(`missing scheduled GC probe ${i + 1}`);
      for (const kind of ['read', 'mark'] as const) {
        reviewPlanSeries(review, `GC ${i + 1}/${kind}`, first[kind].plans, second[kind].plans, 1);
      }
    }
  }
  return review;
}
