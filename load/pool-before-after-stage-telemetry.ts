import type { Arm } from './pool-before-after-summary.ts';

export const stageMarker = 'POOL_STAGE_V1';
export const commonStages = [
  'list_handler','list_remainder','list_db','list_checkout','list_begin','list_context','list_visibility',
  'list_counts','list_rollback','list_tx','list_general_hold','list_auth','list_auth_checkout','list_auth_sql',
  'send_handler','send_remainder','send_preflight','send_detached','send_channel','send_global','send_checkout',
  'send_tx','send_post_commit','send_general_hold','send_auth','send_auth_checkout','send_auth_sql',
  'signin_handler','signin_remainder','signin_admission','signin_db','signin_dispatch','signin_hash','signin_checkout',
  'signin_begin','signin_tx','signin_identity','signin_general_hold','scheduler',
] as const;
export const aOnlyStages = [
  'list_admission','list_history','send_preparation','send_retained','send_worker','send_prep_execution',
  'send_preflight_hold','send_admitted_hold',
] as const;
type Stage = typeof commonStages[number] | typeof aOnlyStages[number];
const allStages = [...commonStages,...aOnlyStages];
const bucketCount = 38;
const maxBoundaryGapMs = 2500;
const lateSampleGapMs = 2500;
const outcomes = ['ok','failed','cancelled'] as const;
type Histogram = {totalNs:number; buckets:number[]};
type Sample = {inFlight:number; oldestTrackedAgeLowerBoundMs:number; untrackedAges:number; histograms:Histogram[]};
type Snapshot = {tick:number; seq:number; monoNs:number; wallMs:number; pools:Record<string,{size:number;idle:number}>;
  stages:Partial<Record<Stage,Sample>>};

export type DiagnosticCellStatus = 'not started'|'complete'|'invalid'|'failed'|'setup-failure'|'setup-invalid';

export function stageCellInvalidation(cell: {status:DiagnosticCellStatus;reason?:string},
  stageBuild: string|false|undefined, telemetryReason?: string) {
  if (stageBuild === undefined || telemetryReason === undefined ||
      (cell.status !== 'complete' && cell.status !== 'invalid' && cell.status !== 'setup-invalid')) return;
  return {status:'invalid' as const,reason:cell.reason ? [cell.reason,telemetryReason].join('; ') : telemetryReason};
}

export const stageTelemetryNotes = {
  attribution:'Absent stages do not exist in the build. For stages marked not measured, no cause is attributed.',
  scope:'Diagnostic only. Interval histograms describe completions, including failures and observed cancellations. In-flight counts and oldest tracked age describe work still open at each sample.',
  window:'Deltas start at the last sample at or before generator start and end at the last sample at or before workload stop. Both samples must be within 2.5 seconds of their boundary to limit spill and the unsampled tail.',
  sampling:'Snapshot sequence numbers detect dropped records. Timer ticks are nominally one second and may skip when the reporter is late. The maximum gap and the count of gaps over 2.5 seconds describe sampling within the covered window. Per-sample summaries report skipped ticks.',
  auth:'Send and Channel-list Account Session SQL is timed separately from domain work. Sign-in has no existing Session to authenticate. Both Channel-list callers share one list lane.',
  sql:'Statement durations include client-side execution, fetching/decoding, network and scheduler wait. PostgreSQL statement deltas measure server execution separately.',
  holds:'Application checkout ownership, ending when the app releases or discards the slot. SQLx asynchronous return/rollback/close, other work and server-side cleanup after detach can account for additional non-idle connections. Pool and stage gauges are sampled separately, so the signed difference can be negative.',
  sendPreflight:'One span per request reaching preflight, from the first checkout or visibility check through the pre-charge decision. It includes visibility, waiting for a concurrent send with the same client message ID, and any committed-retry lookup.',
  remainder:'Per request, handler wall time minus non-overlapping envelope spans. List subtracts Session auth, admission if present, and list DB. Send subtracts Session auth, preflight and the detached persistence join. Sign-in subtracts password admission, sign-in DB and identity lookup. Detailed child stages overlap these envelopes, including sign-in hash inside DB hold. Detached work can outlive a request; join time covers only the caller’s wait.',
  oldest:'Lower bound rounded down by the 100 ms start cohort. Untracked ages count live spans that collided with an older cohort in the bounded ring.',
  scheduler:'One Tokio timer wakeup per second measures delay on the worker that resumes it. The probe cannot rule out starvation on another worker.',
};

export const aMixedStageGaps = {
  sendPreflightCheckout: 'not measured as a standalone stage outside Session auth. The send_preflight pool histogram covers those checkouts.',
  signinIdentityCheckout: 'not measured as a standalone stage. The sign-in identity envelope and general pool histogram include the wait.',
  channelListByOrganization: 'not measured. Both Channel-list callers share the list stages.',
  poolReturnAndBackgroundHolds: 'not measured by request stages. Holds cover application checkout ownership.',
  statementCpu: 'not measured. PostgreSQL statement execution time includes waits.',
};

const bad = (reason:string): never => { throw new Error(reason); };
function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return bad('Invalid integer in stage snapshot');
  return value;
}
function record(value: unknown): Record<string,unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return bad('Invalid object in stage snapshot');
  return value as Record<string,unknown>;
}
function fields(value: unknown, keys: readonly string[]) {
  const row = record(value);
  if (Object.keys(row).length !== keys.length || keys.some(key => !Object.hasOwn(row,key))) {
    bad('Unexpected or missing fields in stage snapshot');
  }
  return row;
}

const upper = (bucket:number) => bucket === bucketCount-1 ? null : 2**(10+bucket);
function histogram(total:unknown, sparse:unknown): Histogram {
  const totalNs = integer(total);
  if (!Array.isArray(sparse) || sparse.length % 2 || sparse.length > 2*bucketCount) return bad('Malformed stage histogram');
  const buckets = Array<number>(bucketCount).fill(0);
  let previous = -1;
  for (let i=0;i<sparse.length;i+=2) {
    const index = integer(sparse[i]), count = integer(sparse[i+1]);
    if (index <= previous || index >= bucketCount || count === 0) bad('Invalid stage histogram bucket');
    buckets[index] = count;
    previous = index;
  }
  return {totalNs,buckets};
}

function validateTotals({totalNs,buckets}: Histogram) {
  let minimum = 0, maximum = 0;
  for (let i=0;i<buckets.length;i++) {
    if (buckets[i] === 0) continue;
    minimum += buckets[i]*(i===0 ? 0 : upper(i-1)!+1);
    maximum += buckets[i]*(upper(i) ?? Infinity);
  }
  if (totalNs < minimum || totalNs > maximum) bad('Stage histogram total is inconsistent with its buckets');
}

export function rawStageLines(log: string) {
  return log.split('\n').filter(line => /^(?:\d{4}-\d\d-\d\dT\S+ )?POOL_STAGE_V1\b/.test(line));
}

function snapshot(line: string, arm: Arm, build: string): Snapshot {
  const body = line.replace(/^\d{4}-\d\d-\d\dT\S+ /,'');
  if (body.length > 128*1024 || !body.startsWith(stageMarker+' ')) return bad('Malformed stage log line');
  let raw: unknown;
  try { raw = JSON.parse(body.slice(stageMarker.length+1)); }
  catch { return bad('Malformed stage snapshot JSON'); }
  const row = fields(raw,['build','tick','seq','monoNs','wallMs','pools','stages']);
  if (row.build !== build) bad('Stage snapshot build-id mismatch');
  const tick = integer(row.tick), seq = integer(row.seq), monoNs = integer(row.monoNs), wallMs = integer(row.wallMs);
  const poolKeys = arm==='A' ? ['general','send_preflight','send_admitted'] : ['general'];
  const poolFields = fields(row.pools,poolKeys);
  const pools = Object.fromEntries(poolKeys.map(pool => {
    const values = poolFields[pool];
    if (!Array.isArray(values) || values.length !== 2) return bad('Malformed pool gauges');
    const size = integer(values[0]), idle = integer(values[1]);
    // SQLx reads size and idle separately; a concurrent grow/shrink can skew them.
    if (size > 20 || idle > 20) bad('Pool gauge exceeds the diagnostic pool budget');
    return [pool,{size,idle}];
  }));
  const names = arm==='A' ? allStages : commonStages;
  const stageFields = fields(row.stages,names);
  const stages = Object.fromEntries(names.map(name => {
    const values = stageFields[name];
    if (!Array.isArray(values) || values.length !== 9) return bad('Malformed stage row');
    const inFlight = integer(values[0]), oldestTrackedAgeLowerBoundMs = integer(values[1]), untrackedAges = integer(values[2]);
    if (untrackedAges > inFlight || (untrackedAges === inFlight && oldestTrackedAgeLowerBoundMs !== 0) ||
        oldestTrackedAgeLowerBoundMs > monoNs/1e6) bad('Invalid stage age gauge');
    const histograms = outcomes.map((_,i) => histogram(values[3+2*i],values[4+2*i]));
    histograms.forEach(validateTotals);
    return [name,{inFlight,oldestTrackedAgeLowerBoundMs,untrackedAges,histograms}];
  }));
  return {tick,seq,monoNs,wallMs,pools,stages};
}

function diff(current: Histogram, previous: Histogram): Histogram {
  const totalNs = current.totalNs-previous.totalNs;
  const buckets = current.buckets.map((count,i) => count-previous.buckets[i]);
  if (totalNs < 0 || buckets.some(count => count < 0)) bad('Regressing stage counters');
  const delta = {totalNs,buckets};
  validateTotals(delta);
  return delta;
}

function checkSequence(previous: Snapshot,current: Snapshot) {
  const monotonicMs = (current.monoNs-previous.monoNs)/1e6;
  const wallMs = current.wallMs-previous.wallMs;
  if (current.seq !== previous.seq+1) bad('Noncontiguous stage snapshot sequence');
  if (current.tick <= previous.tick) bad('Regressing stage snapshot tick');
  if (monotonicMs <= 0 || wallMs <= 0 || Math.abs(wallMs-monotonicMs) > 250) bad('Regressing or misaligned stage clocks');
  for (const stage of allStages) {
    const sample = current.stages[stage], baseline = previous.stages[stage];
    if (sample && baseline) sample.histograms.forEach((value,i) => diff(value,baseline.histograms[i]));
  }
}

function stats({totalNs,buckets}: Histogram) {
  const count = buckets.reduce((sum,n) => sum+n,0);
  const percentile = (fraction:number) => {
    if (!count) return null;
    let rank = Math.ceil(count*fraction);
    const index = buckets.findIndex(n => (rank-=n) <= 0);
    return upper(index);
  };
  return {count,totalNs,p50UpperNs:percentile(.5),p95UpperNs:percentile(.95),p99UpperNs:percentile(.99),
    overflowCount:buckets[bucketCount-1]};
}

type StageSummary = {status:'absent'} | {status:'measured'|'not measured';all:ReturnType<typeof stats>;
  byOutcome:Record<typeof outcomes[number],ReturnType<typeof stats>>;inFlight:number;peakInFlight:number;
  oldestTrackedAgeLowerBoundMs:number;peakUntrackedAges:number;meanSampledInFlight:number};

function summarize(previous: Snapshot, current: Snapshot, samples: readonly Snapshot[]) {
  return Object.fromEntries(allStages.map((name):[Stage,StageSummary] => {
    const sample = current.stages[name], baseline = previous.stages[name];
    if (!sample || !baseline) return [name,{status:'absent'}];
    const delta = sample.histograms.map((value,i) => diff(value,baseline.histograms[i]));
    const byOutcome = {ok:stats(delta[0]),failed:stats(delta[1]),cancelled:stats(delta[2])};
    const all = stats({
      totalNs:delta.reduce((sum,row) => sum+row.totalNs,0),
      buckets:delta[0].buckets.map((_,i) => delta.reduce((sum,row) => sum+row.buckets[i],0)),
    });
    const peakInFlight = Math.max(...samples.map(row => row.stages[name]!.inFlight));
    const oldestTrackedAgeLowerBoundMs = Math.max(...samples.map(row => row.stages[name]!.oldestTrackedAgeLowerBoundMs));
    const peakUntrackedAges = Math.max(...samples.map(row => row.stages[name]!.untrackedAges));
    return [name,{status:peakInFlight || Object.values(byOutcome).some(row => row.count) ? 'measured' : 'not measured',
      all,byOutcome,inFlight:sample.inFlight,peakInFlight,oldestTrackedAgeLowerBoundMs,peakUntrackedAges,
      meanSampledInFlight:samples.reduce((sum,row) => sum+row.stages[name]!.inFlight,0)/samples.length}];
  })) as Record<Stage,StageSummary>;
}

function poolOccupancy(row: Snapshot) {
  const inFlight = (stage: Stage) => row.stages[stage]?.inFlight ?? 0;
  return Object.fromEntries(Object.entries(row.pools).map(([pool,gauges]) => {
    const holds = pool==='general' ? {
      list:inFlight('list_general_hold'),send:inFlight('send_general_hold'),signin:inFlight('signin_general_hold'),
    } : {send:inFlight(pool==='send_preflight' ? 'send_preflight_hold' : 'send_admitted_hold')};
    const inUse = gauges.size-gauges.idle;
    return [pool,{...gauges,holds,unattributedInUse:inUse-Object.values(holds).reduce((sum,n) => sum+n,0)}];
  }));
}

export function unmeasuredStages(arm: Arm) {
  return Object.fromEntries(allStages.map(name => [name,{
    status:arm==='B' && (aOnlyStages as readonly string[]).includes(name) ? 'absent' : 'not measured',
  }]));
}

export function stageTelemetry(raw: readonly string[], arm: Arm, build: string, start?: number, end?: number) {
  try {
    if (start === undefined || end === undefined || end <= start) bad('Missing generator window for stage snapshots');
    const rows = raw.map(line => snapshot(line,arm,build));
    for (let i=1;i<rows.length;i++) checkSequence(rows[i-1],rows[i]);
    const baseline = rows.findLast(row => row.wallMs <= start!);
    if (!baseline || start!-baseline.wallMs > maxBoundaryGapMs) return bad('Missing pre-window stage snapshot');
    const inWindow = rows.filter(row => row.wallMs > start! && row.wallMs <= end!);
    const last = inWindow.at(-1);
    if (!last || end!-last.wallMs > maxBoundaryGapMs) return bad('Missing in-window or final stage snapshot');
    const perSecond = inWindow.map((row,i) => {
      const previous = inWindow[i-1] ?? baseline;
      return {tick:row.tick,seq:row.seq,fromWallMs:previous.wallMs,wallMs:row.wallMs,monoNs:row.monoNs,
        gapMs:(row.monoNs-previous.monoNs)/1e6,skippedTicks:row.tick-previous.tick-1,
        pools:poolOccupancy(row),stages:summarize(previous,row,[row])};
    });
    return {status:'valid' as const,coveredFromMs:baseline.wallMs,coveredThroughMs:last.wallMs,
      preWindowMs:start!-baseline.wallMs,unsampledTailMs:end!-last.wallMs,
      maxSampleGapMs:Math.max(...perSecond.map(row => row.gapMs)),
      lateSamples:perSecond.filter(row => row.gapMs > lateSampleGapMs).length,
      stages:summarize(baseline,last,inWindow),perSecond};
  } catch (error) {
    return {status:'invalid' as const,reason:(error as Error).message};
  }
}

const admissionStages = ['list_admission','signin_admission','send_channel','send_preparation','send_global'] as const;
type StageInterval = Extract<ReturnType<typeof stageTelemetry>,{status:'valid'}>['perSecond'][number];

export function stageRefusalIntervals(intervals: readonly StageInterval[]) {
  return intervals.flatMap(({fromWallMs,wallMs,stages}) => {
    const failed = admissionStages.flatMap(name => {
      const stage = stages[name];
      return stage.status!=='absent' && stage.byOutcome.failed.count ? [[name,stage.byOutcome.failed.count] as const] : [];
    });
    return failed.length ? [{from:fromWallMs,at:wallMs,byStage:Object.fromEntries(failed)}] : [];
  });
}

export type AdmissionStageFailures = ReturnType<typeof stageRefusalIntervals>;
