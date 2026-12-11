import { aaPairs, aaPoints } from './c-aa.ts';
import type { InitializerMargin } from './c-evidence.ts';
import { cMatrix, pointId, type CPoint } from './c-fixture.ts';
import type { Arm } from './c-gates.ts';
import { cLimits, cPointCaps } from './c-limits.ts';
import { pilotPairs } from './paired-rules.ts';

export const rehearsalLabel = 'REHEARSAL / NOT EVIDENCE';
export const tinyLabel = 'DIAGNOSTIC / NOT EVIDENCE';
export const rehearsalReads = 3;
export const rehearsalPlan = cMatrix(false);
export const rehearsalSmall = cMatrix(true).map(point => ({ ...point, lifecycle: false }));
export const rehearsalFullIndices = [20, 24, 25, 26, 27];
export const rehearsalFull = rehearsalFullIndices.map(index => rehearsalPlan[index]);
export const initializerMarginPoints = rehearsalPlan.slice(24, 27).map(pointId);
export type InitializerMargins = Record<string, Partial<Record<Arm, InitializerMargin>>>;

export function initializerMarginProblem(margins: InitializerMargins) {
  for (const point of initializerMarginPoints) {
    for (const arm of ['eager', 'c'] as const) {
      const margin = margins[point]?.[arm];
      if (margin?.trackFunctions !== 'pl' || margin.statementCapMs !== cLimits.sql.denseAccess.statement ||
          !Number.isFinite(margin.roundTripMs) || margin.roundTripMs < 0 ||
          margin.remainingLowerBoundMs !== margin.statementCapMs - margin.roundTripMs || margin.remainingLowerBoundMs <= 0) {
        return `initializer access margin unproven for ${point}/${arm}; see initializer-margin.json`;
      }
    }
  }
}

export function rehearsalBudget() {
  const setup = (points: CPoint[]) => points.reduce((ms, point) => ms + 2 * cPointCaps(point).setup, 0);
  const timed = (points: CPoint[], pairs: number) => setup(points) + pairs * points.reduce((ms, point) => ms + cPointCaps(point).pair, 0);
  const phasesMs = {
    plan: setup(rehearsalPlan),
    aa: 2 * aaPairs * aaPoints.length * cLimits.aa.readArm + aaPoints.reduce((ms, point) =>
      ms + (point.stratum === 'at-cutoff' ? cLimits.aa.point25Template : cPointCaps(point).setup), 0),
    small: timed(rehearsalSmall, pilotPairs),
    full: timed(rehearsalFull, 1),
    cleanupReserve: cLimits.session.cleanup,
  };
  return { phasesMs, sumMs: Object.values(phasesMs).reduce((sum, ms) => sum + ms, 0), ceilingMs: cLimits.session.rehearsal };
}

export async function runRehearsal<T>(io: {
  plan(point: CPoint, index: number): Promise<void>;
  planReadiness(): string | undefined;
  aa(): Promise<boolean>;
  timed(point: CPoint, index: number, pairs: number): Promise<void>;
  aggregate(): T;
  report(summary: T): void;
  stage(phase: string): void;
  withhold(reason: string): never;
}) {
  io.stage('plan-pass');
  for (const [index, point] of rehearsalPlan.entries()) await io.plan(point, index);
  io.stage('plan-readiness');
  const reason = io.planReadiness();
  if (reason) io.withhold(reason);
  io.stage('aa');
  if (!await io.aa()) io.withhold('A/A readiness failed; see aa.json and the retained plans');
  io.stage('small-timed');
  for (const [index, point] of rehearsalSmall.entries()) await io.timed(point, index, pilotPairs);
  io.stage('full-timed');
  for (const [i, point] of rehearsalFull.entries()) await io.timed(point, rehearsalFullIndices[i], 1);
  io.stage('aggregate');
  const summary = io.aggregate();
  io.stage('report');
  io.report(summary);
}
