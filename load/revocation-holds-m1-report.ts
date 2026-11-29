// M1 run validity and cell-step readings.
import { holdInducementReasons, holdsValues, setupReasons, stallReasons } from './revocation-holds-floors.ts';
import { judgeHolds, type HoldsRun } from './revocation-holds-judgment.ts';
import { faultPermitSamples, isFaultPermitTime } from './revocation-holds-m2-report.ts';
import { median } from './revocation-holds-memory.ts';
import { noticeCorrectness } from './revocation-holds-notices.ts';
import { M1_CELLS, M1_STEPS, type M1Slot, type M1Step } from './revocation-holds-m1-plan.ts';
import { m1Readouts } from './revocation-holds-m1-readouts.ts';
import type { PoolStop, SendAdmission } from './revocation-holds-m1-stop.ts';
import { WAIT_BUCKET_MS } from './revocation-holds-permits.ts';

type Readouts = ReturnType<typeof m1Readouts>['readouts'];
type Completed = { baselineSaturated: boolean; readouts: Readouts; admission?: SendAdmission };
type Unfinished = Omit<Partial<Completed>, 'readouts'> & { readouts?: Partial<Readouts> };
type Stop = PoolStop | { rule: 'S2'; admission: SendAdmission };
export type M1Result = M1Slot & { id: string } & (
  | (Completed & { status: 'COMPLETE' })
  | (Unfinished & { status: 'INVALID'; invalidReasons: string[] })
  | (Unfinished & { status: 'STOPPED'; stop: Stop; baselineContradiction: boolean })
);

function registeredAmbiguity(run: HoldsRun) {
  const count = noticeCorrectness(run).details.ambiguous.length;
  return count ? [`${count} revoked-Channel sends indeterminate at a gate edge`] : [];
}

export function m1RunResult(slot: M1Slot, id: string, run: HoldsRun): M1Result {
  const admission = run.m1Admission;
  const measurements = { ...slot, id, ...m1Readouts(run), admission };
  const permits = faultPermitSamples(run);
  const totals = [...new Set(permits.map(s => s.permits_total))];
  const registered = judgeHolds(run);
  const invalidReasons = [
    ...setupReasons(run), ...stallReasons(run), ...holdInducementReasons(holdsValues(run)),
    ...registered.evidence.issues.filter(issue => issue.rule !== 'E6').map(issue => `${issue.rule}: ${issue.message}`),
    ...registered.missingGateInputs,
    ...(!registered.reasons.length ? registeredAmbiguity(run) : []),
  ];
  if (run.e6Observation?.completed !== true) invalidReasons.push('run did not complete the observation');
  if (!admission) invalidReasons.push('missing S2 admission readout');
  if (run.m1MalformedPermitTimes?.some(time => time === null || isFaultPermitTime(run, time))) {
    invalidReasons.push('V3: malformed notice permit sample in the fault or without a usable timestamp');
  }
  if (!totals.length) invalidReasons.push('V3: no notice permit samples in the fault');
  if (totals.some(total => total !== slot.arm)) {
    invalidReasons.push(`V3: permits_total expected ${slot.arm}, observed ${totals.join(', ')}`);
  }
  if (measurements.readouts.r1.attempts === null) invalidReasons.push('R1: no distinct holds samples bracket the counted attempts');
  if (invalidReasons.length) return { ...measurements, status: 'INVALID', invalidReasons };
  if (admission?.aboveBaseline) {
    return { ...measurements, status: 'STOPPED', stop: { rule: 'S2', admission }, baselineContradiction: slot.arm === 9 };
  }
  return { ...measurements, status: 'COMPLETE' };
}

const waitOverflowReason = `not computable: wait percentile exceeds ${WAIT_BUCKET_MS.at(-1)} ms` as const;
type Numeric = { [key: string]: number | null | 'overflow' | Numeric };
type Delta = { [key: string]: number | null | typeof waitOverflowReason | Delta };
function deltas(a: Numeric, b: Numeric): Delta {
  return Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map(key => {
    const left = a[key], right = b[key];
    if (left === 'overflow' || right === 'overflow') return [key, waitOverflowReason];
    if ((left && typeof left === 'object') || (right && typeof right === 'object')) {
      return [key, deltas((left ?? {}) as Numeric, (right ?? {}) as Numeric)];
    }
    return [key, left === null || right === null ? null : ((right ?? 0) as number) - ((left ?? 0) as number)];
  }));
}

const range = (ns: number[]) => ({ min: Math.min(...ns), median: median(ns), max: Math.max(...ns) });
function ranges(rows: Delta[]): Record<string, unknown> {
  return Object.fromEntries([...new Set(rows.flatMap(Object.keys))].map(key => {
    const values = rows.map(row => row[key]);
    if (values.includes(waitOverflowReason)) return [key, waitOverflowReason];
    if (values.some(v => v && typeof v === 'object')) {
      return [key, ranges(values.map(v => (v ?? {}) as Delta))];
    }
    return [key, values.includes(null) ? null : range(values.map(v => (v ?? 0) as number))];
  }));
}

function poolWaitIncreased(a: Readouts['r4'], b: Readouts['r4']) {
  if (a.holdUs === null || a.holdUs <= 0 || b.holdUs === null || b.holdUs <= 0 ||
      a.poolWaitUs === null || b.poolWaitUs === null) return false;
  // Compare the fractions in integer arithmetic so exactly ten percentage points counts.
  const aHold = BigInt(a.holdUs), bHold = BigInt(b.holdUs);
  return 10n * (BigInt(b.poolWaitUs) * aHold - BigInt(a.poolWaitUs) * bHold) >= aHold * bHold;
}

function pair(repeat: number, step: M1Step, results: M1Result[]) {
  const block = results.filter(result => result.repeat === repeat);
  const a = block.find(result => result.arm === 9);
  const b = block.find(result => result.arm === step);
  const ids = { block: repeat, a: a?.id, b: b?.id };
  if (a?.status !== 'COMPLETE' || b?.status !== 'COMPLETE') return { ...ids, complete: false as const };
  const { r1: a1, r9: _a9, r10: _a10, r11: _a11, ...aDelta } = a.readouts;
  const { r1: b1, r9: _b9, r10: _b10, r11: _b11, ...bDelta } = b.readouts;
  const r1Ratio = a1.attempts && b1.attempts !== null ? b1.attempts / a1.attempts : null;
  return {
    ...ids, complete: true as const, baselineSaturated: a.baselineSaturated,
    r1Ratio, efficiency: r1Ratio === null ? null : (r1Ratio - 1) / (step / 9 - 1),
    deltas: deltas(aDelta, bDelta),
    poolWaitMoved: poolWaitIncreased(aDelta.r4, bDelta.r4),
  };
}

function cellReading(step: M1Step, results: M1Result[], rehearsalBlock: boolean) {
  const pairs = [1, 2, 3].map(repeat => pair(repeat, step, results));
  const common = { pairs };
  const stop = results.find(result => result.status === 'STOPPED');
  if (stop) return {
    ...common, reading: 'NOT READ', reason: 'STOPPED', stop,
    note: stop.baselineContradiction ? 'Arm A stop contradicts formal-1 and diag-1' : undefined,
  };
  if (results.some(result => result.status === 'INVALID')) return { ...common, reading: 'NOT READ', reason: 'INVALID' };
  if (rehearsalBlock) return { ...common, reading: 'NOT READ', reason: 'rehearsal block' };
  if (results.length !== 6 || !pairs.every(p => p.complete)) return { ...common, reading: 'NOT READ', reason: 'fewer than three complete pairs' };
  const ratios = pairs.flatMap(p => p.r1Ratio === null ? [] : [p.r1Ratio]);
  const waitMovedToPool = pairs.every(p => p.poolWaitMoved);
  const comparison = {
    deltas: ranges(pairs.map(p => p.deltas)), waitMovedToPool,
    note: waitMovedToPool ? 'Wait moved to the pool' : undefined,
  };
  const comparable = ratios.length === 3 && ratios.every(Number.isFinite);
  const throughput = comparable ? { r1Ratio: range(ratios), efficiency: range(pairs.flatMap(p => p.efficiency === null ? [] : [p.efficiency])) } : {};
  if (!pairs.every(p => p.baselineSaturated)) return { ...common, ...comparison, ...throughput, reading: 'NOT READ', reason: 'baseline not saturated' };
  if (!comparable) return { ...common, ...comparison, reading: 'NOT READ', reason: 'R1 ratio unavailable' };
  const reading = ratios.every(r => r >= 1.10) ? 'RESPONDS'
    : ratios.every(r => r >= 0.90 && r < 1.10) ? 'NO RESPONSE'
    : ratios.every(r => r < 0.90) ? 'WORSE'
    : 'INCONCLUSIVE';
  return { ...common, ...comparison, reading, reason: undefined, ...throughput };
}

export function m1Report(results: M1Result[], rehearsalBlock: boolean) {
  return {
    scored: false, rehearsalBlock, e6: 'INCONCLUSIVE',
    cells: (rehearsalBlock ? M1_STEPS.slice(0, 1) : M1_STEPS).flatMap(step => M1_CELLS.map(cell => {
      const earlierStop = results.find(run => run.cell === cell && run.step < step && run.status === 'STOPPED');
      return {
        cell, step, ...(earlierStop ? { reading: 'NOT READ', reason: 'cell stopped at the previous step', stop: earlierStop } :
          cellReading(step, results.filter(run => run.cell === cell && run.step === step), rehearsalBlock)),
      };
    })),
    runs: results,
  };
}
