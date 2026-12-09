import { poolWait } from './decisions.ts';
import { enclosingCuts, poolResources, type PoolCut } from './pool.ts';
import { replayP95, type ReplayEvidence } from './replay-evidence.ts';
import { nearestRank } from '../harness-core/nearest-rank.ts';
import { fixedSlots, g12, g3, g4a, g4b, operations, schedule, watcherChannel, writeArms, type Mode, type Operation, type Slot } from './plan.ts';
import { expectedStatus, hasInvalidEditedAt, type RequestSample } from './traffic.ts';

export type Verdict = 'PASS' | 'FAIL' | 'NOT EVALUATED';
const pass: Verdict = 'PASS';
const fail: Verdict = 'FAIL';
const missing: Verdict = 'NOT EVALUATED';
const mib = 1024 ** 2;
const maxRss = 2048 * mib;
const peak = (values: readonly number[]) => values.reduce((largest, value) => Math.max(largest, value), 0);
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const percentile = (values: readonly number[], fraction: number) => nearestRank([...values].sort((a, b) => a - b), fraction);
const nonnegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const series = (values: unknown, count: number): values is number[] =>
  Array.isArray(values) && values.length === count && values.every(nonnegative);
const combine = (checks: readonly Verdict[]): Verdict => checks.includes(fail) ? fail : checks.includes(missing) ? missing : pass;
const bound = (value: unknown, limit: unknown): Verdict => nonnegative(value) && nonnegative(limit) ? value <= limit ? pass : fail : missing;

export type FixedRates = Partial<Record<Operation, number>>;
export type TrafficResult = {status: Verdict; byOperation: Record<Operation, number[]>; accepted: Slot[]};

export function judgeTraffic(samples: readonly RequestSample[] | undefined, slots: readonly Slot[], rates: FixedRates,
  tailStartsMs = Infinity): TrafficResult {
  const byOperation: TrafficResult['byOperation'] = {send: [], edit: [], delete: []};
  const accepted: Slot[] = [];
  if (!Array.isArray(samples)) return {status: missing, byOperation, accepted};
  const scheduled = new Map(slots.map(slot => [JSON.stringify([slot.operation, slot.atMs]), slot]));
  const seen = new Set<string>();
  const counts = new Map<string, {scheduled: number; started: number}>();
  const counter = (slot: Slot) => {
    const phase = slot.atMs >= tailStartsMs ? 'tail' : slot.measured ? 'measured' : 'warmup';
    const key = `${slot.operation}/${phase}`;
    const count = counts.get(key) ?? {scheduled: 0, started: 0};
    counts.set(key, count);
    return count;
  };
  for (const slot of slots) counter(slot).scheduled++;
  const checks: Verdict[] = [];
  for (const row of samples) {
    if (!row || typeof row !== 'object') { checks.push(missing); continue; }
    const key = JSON.stringify([row.operation, row.scheduledMs]);
    const slot = scheduled.get(key);
    if (!slot || seen.has(key)) { checks.push(missing); continue; }
    seen.add(key);
    if ((typeof row.error === 'string' && row.error.length > 0) ||
        (Number.isInteger(row.status) && row.status !== expectedStatus(slot.operation))) checks.push(fail);
    if (row.startedMs === null && row.completedMs === null && row.status === null && row.error === null) continue;
    if (!nonnegative(row.startedMs) || row.startedMs < slot.atMs || !nonnegative(row.completedMs) ||
        row.completedMs < row.startedMs || !Number.isInteger(row.status) || row.error !== null) {
      checks.push(missing);
      continue;
    }
    const rate = rates[slot.operation];
    if (!nonnegative(rate) || rate === 0) { checks.push(missing); continue; }
    if (row.startedMs < slot.atMs + 1000 / rate) counter(slot).started++;
    if (slot.measured && row.status === expectedStatus(slot.operation)) {
      byOperation[slot.operation].push(row.completedMs - slot.atMs);
      accepted.push(slot);
    }
  }
  if (seen.size !== scheduled.size) checks.push(missing);
  else for (const count of counts.values()) if (count.started * 100 < count.scheduled * 99) checks.push(fail);
  return {status: combine(checks), byOperation, accepted};
}

type WriteArm = {requests?: RequestSample[]; walBytes?: number};
type WriteArms = Partial<Record<Operation, WriteArm>>;
export type ImpactArm = {requests?: RequestSample[]; deliveryMs?: number[]; appCpu?: number[]; dbCpu?: number[]; rss?: number[];
  active?: number[]; activePeak?: number; poolTimeouts?: number; watcherError?: boolean; oom?: boolean; restarted?: boolean;
  poolCuts?: PoolCut[]; wallFrom?: number; wallTo?: number};
export type PeakArm = {ticks?: import('./process-series.ts').Tick[]; latencyMs?: number[]; errorCount?: number; idleAnon?: number; anonBytes?: number[]; totalMs?: number;
  oom?: boolean; restarted?: boolean; outcomes?: (Pick<RequestSample, 'status' | 'error'> & {index: number; elapsedMs: number})[]};
export type SteadyArm = {requests?: RequestSample[]; rss?: number[]; oom?: boolean; restarted?: boolean};
type Check = {loggedOnce: boolean; stateMatches: boolean; searchConsistent?: boolean; dbStateMatches: boolean;
  responseEditedAtMismatch: boolean; editedAtMismatch: boolean};
export type Round = {round: number; typical?: WriteArms; maximum?: WriteArms; impact?: {baseline?: ImpactArm; mixed?: ImpactArm};
  peak?: {maximum?: Partial<Record<Operation, PeakArm>>; expansion?: Partial<Record<Operation, PeakArm>>}; steady?: SteadyArm;
  replay?: Partial<Record<'send-only' | 'mixed', ReplayEvidence>>;
  checks?: Partial<Record<typeof correctnessBlocks[number], Check>>};

export function judgeWrite(set: WriteArms | undefined, size: keyof typeof g12) {
  const {count, rate, members} = g12[size];
  const traffic = (operation: Operation) => judgeTraffic(set?.[operation]?.requests,
    fixedSlots([{operation, rate, members, firstMember: 0}], 0, count / rate), {[operation]: rate});
  const sends = traffic('send'), edits = traffic('edit'), deletes = traffic('delete');
  const armStatus = [sends.status, edits.status, deletes.status];
  const send = sends.byOperation.send, edit = edits.byOperation.edit, del = deletes.byOperation.delete;
  const e95 = percentile(edit, 0.95), d95 = percentile(del, 0.95), s95 = percentile(send, 0.95);
  const limits = size === 'typical' ? [150, 300, 150, 300] : [500, 1000, 300, 600];
  const latency = combine([...armStatus, bound(e95, limits[0]), bound(percentile(edit, 0.99), limits[1]),
    bound(d95, limits[2]), bound(percentile(del, 0.99), limits[3]),
    ...(size === 'maximum' ? [bound(e95, s95 === undefined ? undefined : s95 * 2.5), bound(d95, s95 === undefined ? undefined : s95 * 1.5)] : [])]);
  const perOperation = (operation: Operation, n: number) => {
    const bytes = set?.[operation]?.walBytes;
    return nonnegative(bytes) && n ? bytes / n : NaN;
  };
  const sendWal = perOperation('send', send.length);
  return {latency, wal: combine([...armStatus, bound(perOperation('edit', edit.length), sendWal * 2.5),
    bound(perOperation('delete', del.length), sendWal * 1.5)])};
}

export function judgeImpactResources(arm: ImpactArm | undefined, expectedDeliveries: number) {
  const delivery = series(arm?.deliveryMs, expectedDeliveries) ? arm.deliveryMs : [];
  const cpu = (rows: unknown) => series(rows, g3.measuredSeconds) ?
    combine([bound(mean(rows), 6), bound(percentile(rows, 0.99), 8)]) : missing;
  return combine([processHealth(arm), bound(percentile(delivery, 0.95), 200), bound(percentile(delivery, 0.99), 500), cpu(arm?.appCpu), cpu(arm?.dbCpu),
    series(arm?.rss, g3.measuredSeconds) ? bound(peak(arm.rss), maxRss) : missing,
    series(arm?.active, arm?.active?.length ?? 0) ? bound(percentile(arm.active, 0.95), 24) : missing,
    bound(arm?.activePeak, 32), bound(arm?.poolTimeouts, 0)]);
}

function impactArm(arm: ImpactArm | undefined, isMixed: boolean) {
  const lanes = isMixed ? [...g3.sends, ...g3.mutations] : g3.sends;
  const sample = judgeTraffic(arm?.requests, fixedSlots(lanes, g3.warmupSeconds, g3.measuredSeconds, g3.tailSeconds),
    Object.fromEntries(lanes.map(lane => [lane.operation, lane.rate])), (g3.warmupSeconds + g3.measuredSeconds) * 1000);
  const latency = [percentile(sample.byOperation.send, 0.95), percentile(sample.byOperation.send, 0.99)];
  const watchers = Array<number>(g3.channels).fill(0);
  for (let member = 0; member < g3.sockets; member++) watchers[watcherChannel(member)]++;
  const expectedDeliveries = sample.accepted.reduce((total, slot) =>
    total + (slot.operation === 'send' ? watchers[watcherChannel(slot.member)] - 1 : 0), 0);
  const windows = Array.isArray(arm?.poolCuts) && nonnegative(arm.wallFrom) && arm.wallTo === arm.wallFrom + g3.measuredSeconds * 1000 ?
    enclosingCuts(arm.poolCuts, arm.wallFrom, arm.wallTo) : [];
  const {active, activePeak, poolTimeouts} = poolResources(windows);
  const resources = {...arm, active, activePeak,
    poolTimeouts: (poolTimeouts ?? 0) > 0 ? poolTimeouts : arm?.poolTimeouts};
  const pool = poolWait(windows);
  return {latency, status: combine([pool, arm?.watcherError === true ? fail : arm?.watcherError === false ? pass : missing, sample.status, bound(latency[0], 100), bound(latency[1], 250),
    judgeImpactResources(resources, expectedDeliveries)])};
}

export function judgeImpact(impact: Round['impact']) {
  const baseline = impactArm(impact?.baseline, false), mixed = impactArm(impact?.mixed, true);
  const ratios = baseline.latency.map((value, i) => bound(mixed.latency[i], value === undefined ? undefined : value * 1.10));
  return combine([baseline.status, mixed.status, ...ratios]);
}

function processHealth(arm: {oom?: boolean; restarted?: boolean} | undefined): Verdict {
  return arm?.oom === true || arm?.restarted === true ? fail : arm?.oom === false && arm.restarted === false ? pass : missing;
}

export function judgePeak(arms: NonNullable<Round['peak']>['maximum']) {
  const maxima = Object.fromEntries(operations.map(operation => {
    const arm = arms?.[operation];
    return [operation, nonnegative(arm?.totalMs) && series(arm.anonBytes, Math.floor(arm.totalMs / 100)) && arm.anonBytes.length ?
      peak(arm.anonBytes) : NaN];
  })) as Record<Operation, number>;
  const flags = operations.flatMap(operation => {
    const arm = arms?.[operation];
    return [processHealth(arm), bound(arm?.errorCount, 0), series(arm?.latencyMs, g4a.count) ? pass : missing];
  });
  const delta = (op: Operation, baseline: unknown, limit: number): Verdict =>
    nonnegative(maxima[op]) && nonnegative(baseline) ? bound(maxima[op], baseline + limit * mib) : missing;
  return combine([...flags, delta('edit', arms?.edit?.idleAnon, 192), delta('delete', arms?.delete?.idleAnon, 112),
    delta('edit', maxima.send, 80)]);
}

export function judgeSteady(arm: SteadyArm | undefined) {
  const {lanes, warmupSeconds, measuredSeconds} = g4b;
  const sample = judgeTraffic(arm?.requests, fixedSlots(lanes, warmupSeconds, measuredSeconds),
    Object.fromEntries(lanes.map(lane => [lane.operation, lane.rate])));
  const rss = series(arm?.rss, measuredSeconds) ? arm.rss : [];
  return combine([sample.status, processHealth(arm), rss.length ? bound(peak(rss), maxRss) : missing,
    bound(mean(rss.slice(-300)), 1.05 * mean(rss.slice(0, 300)))]);
}

export const correctnessBlocks = [...writeArms(operations).map(arm => arm.block), 'G3-send-only', 'G3-mixed', 'G4a-maximum-send', 'G4a-maximum-edit',
  'G4a-maximum-delete', 'G4a-expansion-send', 'G4a-expansion-edit', 'G4a-expansion-delete', 'G4b',
  'G6-send-only', 'G6-mixed'] as const;

export function judgeCorrectness(checks: Round['checks']) {
  return combine(correctnessBlocks.flatMap(block => {
    const check = checks?.[block];
    const timestampsMatch = [check?.responseEditedAtMismatch, check?.editedAtMismatch]
      .map(value => typeof value === 'boolean' ? !value : undefined);
    return [check?.loggedOnce, check?.stateMatches, check?.searchConsistent, check?.dbStateMatches, ...timestampsMatch]
      .map(value => value === true ? pass : value === false ? fail : missing);
  }));
}

function responseEditedAtMismatch(row: Round | undefined) {
  return [
    ...writeArms(operations).map(({size, operation}) => row?.[size]?.[operation]?.requests),
    row?.impact?.baseline?.requests, row?.impact?.mixed?.requests,
    ...operations.flatMap(operation => [row?.peak?.maximum?.[operation]?.outcomes, row?.peak?.expansion?.[operation]?.outcomes]),
    row?.steady?.requests, row?.replay?.['send-only']?.preparation, row?.replay?.mixed?.preparation,
  ].some(hasInvalidEditedAt);
}

export const replayRatio = (baseline: number | undefined, mixed: number | undefined) =>
  bound(mixed, baseline === undefined ? undefined : baseline * 1.10);

export function judgeReplay(replay: Round['replay']) {
  const baseline = replayP95(replay?.['send-only'], 1000, 1000, false);
  const mixed = replayP95(replay?.mixed, 1000, 1000, true);
  return combine([baseline.status, mixed.status,
    replayRatio(baseline.ms, mixed.ms)]);
}

function judgeRound(row: Round | undefined) {
  const typical = judgeWrite(row?.typical, 'typical'), maximum = judgeWrite(row?.maximum, 'maximum');
  return {G1: typical.latency, G2: maximum.latency, G3: judgeImpact(row?.impact),
    G4a: combine([judgePeak(row?.peak?.maximum), judgePeak(row?.peak?.expansion)]), G4b: judgeSteady(row?.steady),
    G5: combine([typical.wal, maximum.wal]), G6: judgeReplay(row?.replay),
    G7: responseEditedAtMismatch(row) ? fail : judgeCorrectness(row?.checks)};
}

export function judge(mode: Mode | 'smoke', rows: readonly Round[]) {
  if (mode !== 'rehearsal' && mode !== 'formal') return {status: missing, rounds: []};
  const rounds = schedule(mode).map(({round}) => {
    const found = rows.filter(row => row?.round === round);
    return {round, gates: judgeRound(found.length === 1 ? found[0] : undefined)};
  });
  const status = combine([...rounds.flatMap(({gates}) => Object.values(gates)), ...(rows.length === rounds.length ? [] : [missing])]);
  return {status, rounds};
}
