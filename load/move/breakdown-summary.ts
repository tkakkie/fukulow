import { admissionEvidence } from './diagnostic-admission.ts';
import type { captureDiagnostic } from './diagnostic.ts';
import { diagnosticIntegrity, type DiagnosticSummary } from './diagnostic-integrity.ts';
import type { captureBreakdownPg, BreakdownStatement } from './breakdown-pg.ts';
import { controlRates, overheadWindows } from './breakdown-control.ts';
import { lockIntervals, sampledWaits } from './breakdown-waits.ts';
import type { ClientOutcome } from './diagnostic-requests.ts';
import { stepId, type Plan, type Step } from './plan.ts';
import type { TimerArm } from './breakdown-plan.ts';
import { summarizeSendTiming } from './breakdown-timings.ts';

type Capture = Awaited<ReturnType<Awaited<ReturnType<typeof captureDiagnostic>>['finish']>>;
type Postgres = Awaited<ReturnType<Awaited<ReturnType<typeof captureBreakdownPg>>['finish']>>;
const exclusiveSteps = ['Sequence allocation', 'Message insert', 'Search term insert', 'Mention insert'] as const;
const clockAllowanceMs = 100;

function clientProblems(k6: NonNullable<Capture['k6']>, id: string) {
  const byId = new Map(k6.requestDispatches.map(row => [row.id, row]));
  const outcomeIds = new Set(k6.requestOutcomes.map(row => row.id));
  const mismatch = k6.requestOutcomes.some(row => {
    const dispatch = byId.get(row.id);
    return !dispatch || row.at < dispatch.at || row.scenario !== dispatch.scenario;
  });
  const wrongArm = [...byId.keys()].some(key => !key.startsWith(id + '-'));
  return k6.invalidRequests || mismatch || wrongArm || byId.size !== k6.requestDispatches.length ||
    outcomeIds.size !== k6.requestOutcomes.length || outcomeIds.size !== byId.size;
}

function safeExclusiveSql(statements: BreakdownStatement[], accepted: number | undefined, committed: number | undefined) {
  if (!accepted || accepted !== committed) return null;
  const timings = exclusiveSteps.map(step => {
    const rows = statements.filter(row => row.step === step && row.topLevel);
    const calls = rows.reduce((sum, row) => sum + row.calls, 0);
    return { step, calls, msPerAccepted: rows.reduce((sum, row) => sum + row.totalMs, 0) / accepted };
  });
  return timings.every(row => row.calls === accepted) ? timings : null;
}

export function channelQueueCriterion(observed: number | null, moveAttempts: number, send503: number | undefined,
  noLostSendResponses: boolean) {
  const minimumSendQueueFull = observed === null ? null : Math.max(0, observed - moveAttempts);
  const status = minimumSendQueueFull && minimumSendQueueFull > 0 ? 'NOT MET'
    : send503 === 0 && noLostSendResponses ? 'MET' : 'NOT EVALUATED';
  return { status, observedCombined: observed, minimumSendQueueFull };
}

function acceptedLatency(outcomes: ClientOutcome[], capture?: Capture) {
  const accepted = outcomes.filter(row => row.scenario === 'send' && row.status === 201);
  return { mean: accepted.length ? accepted.reduce((sum, row) => sum + row.durationMs, 0) / accepted.length : null,
    ...(capture?.k6?.stream.latencies.send ?? { p50: null, p95: null, p99: null }) };
}

export function breakdownArm(p: Plan, step: Step, summary?: DiagnosticSummary, capture?: Capture, db?: Postgres,
  problem?: string, timers: TimerArm = 'timed') {
  const id = stepId(step);
  const send = summary?.lanes.send;
  const accepted = send?.accepted;
  const offered = summary?.started ? { start: summary.started, end: summary.started + p.seconds * 1000 } : null;
  const k6 = capture?.k6, outcomes = k6?.requestOutcomes ?? [];
  const useLog = capture?.app?.anchorRetained && !capture.app.truncationSigns && !capture.app.invalidLines;
  const observed = useLog ? capture.app?.channelQueue?.at(-1)?.count ?? null : null;
  const workProblems = diagnosticIntegrity(p, step, 'all', summary, k6?.stream, summary?.moveVerified === true, {});
  const coverageLimitations = (['reader', 'channels', 'topics'] as const).flatMap(lane => {
    const row = summary?.lanes[lane];
    const issue = `${lane}: unexplained read failures`;
    return row && row.attempted - row.accepted === row.rejected503 + row.clientTimeouts &&
      row.rejected429 === 0 && row.transportErrors === 0 && row.otherErrors === 0 && workProblems.includes(issue)
      ? [issue] : [];
  });
  const sendFailure = send && (send.rejected429 > 0 || send.transportErrors > 0 || send.otherErrors > 0)
    ? `Send failures (HTTP 429: ${send.rejected429}, transport errors: ${send.transportErrors}, other errors: ${send.otherErrors})`
    : null;
  const clientReconciled = !!k6 && k6.stream.invalidPoints === 0 && !clientProblems(k6, id) &&
    outcomes.filter(row => row.scenario === 'send' && row.status === 201).length === accepted &&
    outcomes.filter(row => row.scenario === 'send' && row.status === 503).length === send?.rejected503 &&
    outcomes.filter(row => row.scenario === 'send' && row.terminal === 'timeout').length === send?.clientTimeouts;
  const clientGood = clientReconciled && !sendFailure;
  const queue = channelQueueCriterion(observed, step.arm === 'move' ? (summary?.lanes.move?.attempted ?? p.seconds + 2) : 0,
    send?.rejected503, clientGood && !!send && send.clientTimeouts === 0 && send.transportErrors === 0);
  const clock = capture?.clock;
  const clockGood = !!clock && clock.wallMs > 0 && Math.abs(clock.driftMs) <= clockAllowanceMs &&
    [clock.start, clock.end].every(row => row && Math.abs(row.offsetMs) <= clockAllowanceMs && row.roundTripMs <= 2 * clockAllowanceMs);
  const statements = db?.statements?.map(row => ({ ...row, meanMs: row.totalMs / row.calls })) ?? [];
  const haveCommit = statements.some(row => row.step === 'COMMIT' && row.topLevel);
  const schedule = capture?.postgres.schedule;
  const windows = offered && schedule && clockGood && clientGood ? overheadWindows(schedule, offered, outcomes) : [];
  const waits = offered && schedule ? sampledWaits(capture?.postgres.samples ?? [], offered, schedule) : null;
  const lock = db?.lock && capture ? lockIntervals(db.lock, capture.window) : null;
  const postgresSettingsVerified = !!db?.before && ['track_io_timing', 'track_wal_io_timing', 'log_lock_waits',
    'compute_query_id', 'pg_stat_statements.track_utility'].every(name => db.before?.settings[name] === 'on');
  const committed = db?.committed?.count ?? null;
  const logTiming = capture?.app?.sendTiming;
  const timing = logTiming && summarizeSendTiming(logTiming.records, outcomes, clockGood ? offered : null,
    committed, logTiming.invalid);
  const captureProblems = [
    ...(problem ? [problem] : []), ...workProblems.filter(item => !coverageLimitations.includes(item)),
    ...(!clockGood ? ['clock coverage failed'] : []),
    ...(!clientReconciled ? ['k6 stream or request records failed reconciliation'] : []),
    ...(sendFailure ? [sendFailure] : []),
    ...(!db?.statementCountersIntact || !haveCommit || !statements.some(row => row.step === 'Message insert' && row.topLevel)
      ? ['missing, evicted or reset PostgreSQL statement counters'] : []),
    ...(!postgresSettingsVerified || !db?.wal || !db.io?.length || db.io.some(row => !row.delta) ? ['incomplete PostgreSQL I/O measurements'] : []),
    ...(!lock ? ['missing or rotated PostgreSQL lock log'] : []),
    ...(!waits || waits.coveredMs < 15_000 || capture?.postgres.failures ||
      !db?.cost || db.cost.calls !== capture?.postgres.samples.length ? ['insufficient wait sampler coverage or accounting'] : []),
    ...(!useLog ? ['missing or rotated app log'] : []),
    ...(timers === 'timed' && !timing?.valid ? ['Send timers failed request or committed Message reconciliation'] : []),
    ...(db?.failures ?? []), ...(capture?.failures ?? []),
    ...(db?.committed && accepted !== undefined && send
      && (db.committed.count < accepted || db.committed.count > accepted + send.clientTimeouts + send.transportErrors + send.otherErrors)
      ? ['committed Message count disagrees with client outcomes'] : []),
  ];
  const exclusiveSql = db?.statementCountersIntact ? safeExclusiveSql(statements, accepted, committed ?? undefined) : null;
  const perAcceptedMs = accepted ? p.seconds * 1000 / accepted : null;
  const fourMs = 1000 / p.sendRate;
  const knownSqlMs = exclusiveSql?.reduce((sum, row) => sum + row.msPerAccepted, 0) ?? null;
  const holdMs = timing?.valid && clientGood && useLog ? timing.phaseMs.channel_hold.mean : null;
  const demandPercent = holdMs === null ? null : 100 * holdMs / fourMs;
  return { step: id, timers, offered, captureProblems: [...new Set(captureProblems)], coverageLimitations,
    criteria: {
      noSendClientTimeout: send && clientGood ? send.clientTimeouts === 0 ? 'MET' : 'NOT MET' : 'NOT EVALUATED',
      channelQueue: queue,
      perChannelUtilisationBelow100Percent: demandPercent === null ? 'NOT EVALUATED' : demandPercent < 100 ? 'MET' : 'NOT MET',
    },
    capacity: { accepted: accepted ?? null, committed, seconds: p.seconds, targetPerSecond: p.sendRate,
      perSecond: accepted === undefined ? null : accepted / p.seconds,
      perAcceptedMs, targetMs: fourMs, gapMs: perAcceptedMs === null ? null : perAcceptedMs - fourMs,
      demandPercent, holdOnlyPerSecond: holdMs ? 1000 / holdMs : null,
      effectiveIntervalMinusHoldMs: perAcceptedMs === null || holdMs === null ? null : perAcceptedMs - holdMs,
      knownSqlMs, effectiveIntervalOutsideCountMatchedSqlMs: perAcceptedMs === null || knownSqlMs === null ? null : perAcceptedMs - knownSqlMs },
    clientHttpMs: acceptedLatency(outcomes, capture), workload: summary?.lanes ?? null, clientLatenciesMs: k6?.stream.latencies ?? {},
    cpu: capture?.containers.steadyCpu ?? null,
    timing: timing ?? null,
    writerCheckout: offered ? admissionEvidence(true, capture?.app, offered).pools?.send_admitted ?? null : null,
    database: { window: { before: db?.before?.at ?? null, after: db?.after?.at ?? null }, settings: db?.before?.settings ?? null,
      statementCountersIntact: db?.statementCountersIntact ?? false, statements, exclusiveSql,
      waits, lock, wal: db?.wal ?? null, io: db?.io ?? null },
    overhead: { windows, comparison: controlRates(windows), sampler: db?.cost ?? null,
      issued: capture?.postgres.issued ?? null, skippedTicks: capture?.postgres.skippedTicks ?? null },
  };
}
