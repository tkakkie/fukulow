// One completed M1 run's diagnostic readouts.
import { percentile, poolWindow } from './revocation-burst-judgment.ts';
import { stallMessagesAfterResume } from './revocation-holds-evidence.ts';
import { holdsValues } from './revocation-holds-floors.ts';
import type { HoldsRun } from './revocation-holds-judgment.ts';
import { faultPermitSamples, permitFaultEvidence } from './revocation-holds-m2-report.ts';
import { median } from './revocation-holds-memory.ts';
import { PERMIT_CALLERS, WAIT_BUCKET_MS } from './revocation-holds-permits.ts';
import { edges } from './revocation-holds-plan.ts';
import { poolBrackets, retriesWithin, timedSamples, wallInterval } from './revocation-holds-samples.ts';

const max = (values: number[]) => values.length ? Math.max(...values) : null;
const middle = (values: number[]) => values.length ? median(values) : null;
const ratio = (a: number, b: number) => b > 0 ? a / b : null;

function permitReadouts(run: HoldsRun, attempts: number | undefined) {
  const samples = faultPermitSamples(run);
  const first = samples[0], last = samples.at(-1);
  const gauge = permitFaultEvidence(run, attempts);
  const timing = gauge?.b3.callerTiming.retry;
  const waitPercentile = (p: number) => {
    if (!first || !last || first === last) return null;
    const count = last.retry.wait_count - first.retry.wait_count;
    if (count <= 0) return null;
    return WAIT_BUCKET_MS.find(ms => last.retry[`wait_le_${ms}_ms`] - first.retry[`wait_le_${ms}_ms`] >= p * count) ?? ('overflow' as const);
  };
  return {
    r2: {
      samples: gauge?.b1.samples ?? null,
      saturatedSamples: gauge?.b1.saturatedSamples ?? null,
      saturatedShare: gauge ? ratio(gauge.b1.saturatedSamples, gauge.b1.samples) : null,
      occupancyTimeFraction: gauge?.b1.occupancyTimeFraction ?? null,
    },
    r3: {
      retryWaitingShare: ratio(samples.filter(s => s.retry.waiting > 0).length, samples.length),
      waitP50Ms: waitPercentile(0.5), waitP95Ms: waitPercentile(0.95),
      preAttemptDeadlines: gauge?.b2.preAttemptDeadlines ?? null,
      waitAbandoned: gauge?.b2.waitAbandoned ?? null,
    },
    r4: {
      holdUs: timing?.holdUs ?? null, poolWaitUs: timing?.poolWaitUs ?? null, statementUs: timing?.statementUs ?? null,
      poolWaitShare: timing ? ratio(timing.poolWaitUs, timing.holdUs) : null,
    },
    statementUsPerGrant: Object.fromEntries(PERMIT_CALLERS.map(caller => [
      caller, first && last && gauge ? ratio(gauge.b3.callerTiming[caller].statementUs, last[caller].granted - first[caller].granted) : null,
    ])),
    r11: gauge?.b1.relayInFlight ?? null,
    baselineSaturated: Boolean(gauge?.b1.met && gauge.b2.met),
  };
}

function poolReadout(run: HoldsRun, from: number, to: number) {
  const samples = run.pool.filter(sample => {
    const time = wallInterval(run, sample.wallMs);
    return time && time[0] >= from && time[1] <= to;
  });
  const used = samples.map(s => s.fields.in_use).filter(Number.isFinite);
  const waiting = samples.map(s => s.fields.waiting).filter(Number.isFinite);
  return {
    inUseMax: max(used), samplesAt20: used.filter(n => n === 20).length,
    waitingMedian: middle(waiting), waitingMax: max(waiting),
    acquireTimeouts: poolWindow(poolBrackets(run, from, to), from, to)?.timeouts ?? null,
  };
}

export function stallReadouts(run: Pick<HoldsRun, 'stallSends' | 'm1Admission' | 'e6PerId' | 'targets' |
  'bystanderCloses' | 'lateBystanderCloses' | 'serverCloses'>) {
  const failuresByStatus: Record<string, number> = {};
  for (const send of run.stallSends ?? []) {
    if (send.status !== 201) failuresByStatus[send.status] = (failuresByStatus[send.status] ?? 0) + 1;
  }
  const categories: Record<string, number> = {};
  for (const message of run.e6PerId?.messages ?? []) {
    const key = 'delivery' in message ? `${message.category}/${message.delivery}` : message.category;
    categories[key] = (categories[key] ?? 0) + 1;
  }
  return {
  r8: { rejectionsByKind: run.m1Admission?.byKind ?? {}, failuresByStatus, admissionRejections: run.m1Admission?.total ?? null },
  r9: {
    status: run.e6PerId?.status ?? null, issues: run.e6PerId?.issues ?? [], categories,
    perId: run.e6PerId?.messages.map(m => ({
      clientMessageId: m.send.clientMessageId, sender: m.send.sender, category: m.category,
      ...('delivery' in m ? { delivery: m.delivery } : {}), ...('reason' in m ? { reason: m.reason } : {}),
    })) ?? [],
    stallMessagesAfterResumeMin: run.targets.length ? Math.min(...run.targets.map(stallMessagesAfterResume)) : null,
  },
  r10: {
    target: run.targets.filter(t => t.close || t.lateClose).length,
    bystander: run.bystanderCloses.length + (run.lateBystanderCloses?.length ?? 0),
    server: run.serverCloses.length, proxy: run.targets.reduce((sum, t) => sum + t.stall.closes.length, 0),
  },
  };
}

export function m1Readouts(run: HoldsRun) {
  const { certainFrom: from, certainTo: to } = edges(run.times);
  const { retries, start, end } = retriesWithin(timedSamples(run), from, to);
  const attempts = start && end && end.serverMs > start.serverMs ? retries : undefined;
  const { r2, r3, r4, r11, baselineSaturated, statementUsPerGrant } = permitReadouts(run, attempts);
  const rechecks = run.statements.filter(s => s.recheck && s.at >= from && s.at + s.ms <= to).map(s => s.ms);
  const holds = holdsValues(run);
  const metrics = run.metrics;
  return {
    baselineSaturated,
    readouts: {
      r1: { attempts: attempts ?? null, attemptsPerSecond: attempts === undefined ? null : ratio(attempts * 1000, to - from) },
      r2, r3, r4,
      r5: poolReadout(run, from, to),
      r6: { relayMedianMs: middle(rechecks), relayP95Ms: rechecks.length ? percentile(rechecks, 95) : null, statementUsPerGrant },
      r7: {
        held: metrics?.revocation_held ?? null, highWaterMark: holds.hwm ?? null, delivered: metrics?.revocation_delivered_after_hold ?? null,
        retiredRetries: metrics?.revocation_retired_retries ?? null, retiredTimeout: metrics?.revocation_retired_timeout ?? null,
        retiredGlobalCap: metrics?.revocation_retired_global_cap ?? null, retiredRegistrationCap: metrics?.revocation_retired_registration_cap ?? null,
        retiredFenced: metrics?.revocation_retired_fenced ?? null, recheckErrors: metrics?.revocation_recheck_errors ?? null,
      },
      ...stallReadouts(run),
      r11,
    },
  };
}
