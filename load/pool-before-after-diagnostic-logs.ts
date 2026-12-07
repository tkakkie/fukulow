import { counterDeltas } from './pool-before-after-diagnostic-counters.ts';
import type { AdmissionStageFailures } from './pool-before-after-stage-telemetry.ts';
import type { Arm } from './pool-before-after-summary.ts';

export const waitFields = [100,500,1000,5000,10000,25000,50000,100000,500000,1000000,5000000]
  .map(edge => `wait_le_${edge}_us`).concat('wait_count');
const poolFields = ['version','interval_ms','sample_sequence','sample_elapsed_ms','sample_started_unix_ms',
  'in_use','idle','waiting','checkout_in_use','checkout_in_use_peak','acquire_in_flight_peak',
  'acquire_success','acquire_timeout','acquire_closed','acquire_io','acquire_database','acquire_other',
  'acquire_cancelled',...waitFields,...[0,1,2,4,8,16,24,32,48,64,100].map(edge => `occupancy_le_${edge}`),'occupancy_count'];
const admissionFields = ['version','interval_ms','sample_sequence','sample_elapsed_ms','running_peak','waiting_peak',
  'admitted_immediate','admitted_after_wait','cancelled_waiters','granted_then_dropped','expired',...waitFields];
const poolNames = ['general','send_preflight','send_admitted'];
const admissionKinds = ['send_channel_queue','send_global_queue','send_channel','send_global','send_preparation',
  'send_preflight_pool','watermark_channel','watermark_global','notification_channel','notification_global',
  'notification_organization','notification_execution','socket','password','channel_list_global_queue',
  'channel_list_organization_queue','channel_list_member_queue','channel_list_wait_expired'];
const failureKinds = ['pool_timeout','pool_closed','deadline','io','database','other'];
const operations = ['send','watermark','invite_cleanup_enumerate','invite_cleanup_batch','operation_receipts_discovery',
  'operation_receipts_expiry','dm_discovery_reclamation'];
const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const legacyAdmission = new RegExp(`^admission_rejected operation=(send|watermark) scope=(global_queue|channel_queue|global|channel) organization=(${uuid}) channel=(${uuid})$`);
const legacyDeadline = new RegExp(`^work_deadline_expired operation=(send|watermark) organization=(${uuid}) channel=(${uuid})$`);
const legacyTimeout = /^(?:database operation failed|expired-session cleanup failed): pool timed out while waiting for an open connection$/;

export type AppLog = {at:number; event:string; fields:Record<string,unknown>};
function numbers(fields: Record<string, unknown>, keys: string[]) {
  return Object.fromEntries(keys.flatMap(key => typeof fields[key] === 'number' && Number.isFinite(fields[key])
    ? [[key,fields[key] as number]] : []));
}

export function parseAppLog(line: string, arm: Arm): AppLog | undefined {
  // docker logs --timestamps places one RFC3339 timestamp before the original line.
  const match = /^(\S+) (.*)$/.exec(line.trim());
  if (!match) return;
  const at = Date.parse(match[1]);
  if (!Number.isFinite(at)) return;
  const body = match[2];
  if (arm === 'B') {
    if (legacyTimeout.test(body)) return {at,event:'database_failure',fields:{kind:'pool_timeout',source:'legacy stderr',message:body}};
    const admission = legacyAdmission.exec(body);
    if (admission) return {at,event:'admission_rejected',fields:{operation:admission[1],scope:admission[2],organization:admission[3],channel:admission[4]}};
    const deadline = legacyDeadline.exec(body);
    if (deadline) return {at,event:'work_deadline_expired',fields:{operation:deadline[1],organization:deadline[2],channel:deadline[3]}};
    return;
  }
  if (body === 'event=database_failure operation=dm_discovery_reclamation') {
    return {at,event:'database_failure',fields:{operation:'dm_discovery_reclamation'}};
  }
  let row;
  try { row = JSON.parse(body); } catch { return; }
  if (row?.target !== 'fukulow' || typeof row.fields?.event !== 'string') return;
  if (row.fields.event === 'http_completed' && row.span?.status !== 429 && row.span?.status !== 503) return;
  // Drop matching lines containing credential-like payloads. Serialize only known fields
  // with numeric, boolean or fixed-enum values, never raw messages, URLs or request spans.
  if (/@|\b[0-9a-f]{64}\b|bearer\s|"(?:[\w-]*(?:token|email|password)|authorization|cookie|message|details)"\s*:/i.test(JSON.stringify(row))) return;
  const {fields,span} = row;
  const event = fields.event;
  switch (event) {
    case 'pool_stats':
      if (fields.version !== 3 || !poolNames.includes(fields.pool)) return;
      return {at,event,fields:{pool:fields.pool,...numbers(fields,poolFields),peak_counts_valid:fields.peak_counts_valid === true}};
    case 'channel_list_admission':
      return {at,event,fields:numbers(fields,admissionFields)};
    case 'admission_rejected':
      if (!admissionKinds.includes(fields.kind)) return;
      return {at,event,fields:{kind:fields.kind,...numbers(fields,['count'])}};
    case 'work_deadline_expired':
      if (!operations.includes(fields.operation)) return;
      return {at,event,fields:{operation:fields.operation}};
    case 'database_failure':
      return {at,event,fields:{
        ...(failureKinds.includes(fields.kind) ? {kind:fields.kind} : {}),
        ...(operations.includes(fields.operation) ? {operation:fields.operation} : {}),
        ...(['deadline','unavailable'].includes(fields.failure_kind) ? {failure_kind:fields.failure_kind} : {}),
      }};
    case 'http_completed':
      return {at,event,fields:numbers(span,['status','duration_ms'])};
  }
}

export function summarizeAppLogs(events: AppLog[]) {
  const previous = new Map<string,{at:number;counters:Record<string,number>}>();
  const poolSamples = events.filter(row => row.event === 'pool_stats').sort((a,b) => a.at-b.at).map(({at,fields}) => {
    const pool=String(fields.pool);
    const sampleAt=typeof fields.sample_started_unix_ms === 'number' ? fields.sample_started_unix_ms : at;
    const counters = numbers(fields,['acquire_timeout',...waitFields]);
    const baseline=previous.get(pool);
    const deltas = counterDeltas(counters,baseline?.counters);
    previous.set(pool,{at:sampleAt,counters});
    return {at:sampleAt,pool,deltaElapsedMs:baseline ? sampleAt-baseline.at : null,
      ...numbers(fields,['sample_sequence','sample_elapsed_ms','in_use','waiting','checkout_in_use','checkout_in_use_peak','acquire_in_flight_peak']),
      peak_counts_valid:fields.peak_counts_valid,acquire_timeouts:deltas.acquire_timeout ?? null,
      waitHistogramCumulativeBucketDeltas:Object.fromEntries(waitFields.map(key => [key,deltas[key] ?? null]))};
  });
  return {poolSamples,timeoutTimes:events.filter(row => row.event === 'database_failure' && row.fields.kind === 'pool_timeout').map(row => row.at),
    eventCounts:Object.fromEntries([...new Set(events.map(row => row.event))].map(event => [event,events.filter(row => row.event === event).length]))};
}

export function parseProbeLogs(log: string) {
  const samples: {second:number;at:number;scheduledAt:number;dispatchLagMs:number;activeVUs:number}[] = [];
  let malformed = 0;
  for (const line of log.split('\n')) {
    if (!line.startsWith('POOL_PROBE ')) continue;
    try {
      const {second,at,scheduledAt,dispatchLagMs,activeVUs} = JSON.parse(line.slice('POOL_PROBE '.length));
      if (![second,at,scheduledAt,dispatchLagMs,activeVUs].every(Number.isInteger) ||
          second < 0 || activeVUs < 0 || at - scheduledAt !== dispatchLagMs) throw new Error('Invalid probe');
      samples.push({second,at,scheduledAt,dispatchLagMs,activeVUs});
    } catch { malformed++; }
  }
  return {samples:samples.sort((a,b) => a.second-b.second),malformed};
}

export function parseRequestTimings(log: string) {
  const keys = ['index','at','status','errorCode','duration','blocked','connecting','sending','waiting','receiving','wallMs'] as const;
  return log.split('\n').flatMap(line => {
    if (!line.startsWith('POOL_TIMING ')) return [];
    try {
      const row = JSON.parse(line.slice('POOL_TIMING '.length));
      if (!['send','reads','signin','reader'].includes(row.kind) ||
          keys.some(key => !Number.isFinite(row[key]) || row[key] < 0)) return [];
      return [{kind:row.kind,...numbers(row,[...keys])}];
    } catch { return []; }
  });
}

type Lane = 'send' | 'reads' | 'signin' | 'reader';
const refusal = /^POOL_REFUSAL (send|reads|signin|reader) (\d+)\r?$/;

export function refusalSummary(generatorLog: string, events: readonly AppLog[] | undefined, start?: number, end?: number,
  stages?: AdmissionStageFailures) {
  if (start === undefined || end === undefined || end<start) return {status:'not available' as const};
  const seconds = new Map<number,Partial<Record<Lane,number>>>();
  for (const line of generatorLog.split('\n')) {
    const match = refusal.exec(line);
    if (!match) continue;
    const at = Number(match[2]);
    if (!Number.isSafeInteger(at) || at<start || at>end) continue;
    const second = Math.floor((at-start)/1000);
    const lane = match[1] as Lane;
    const counts = seconds.get(second) ?? {};
    counts[lane] = (counts[lane] ?? 0)+1;
    seconds.set(second,counts);
  }
  const previous = new Map<string,{at:number;count:number}>();
  const reasons = events?.flatMap(({at,event,fields}) => {
    const listExpiry = event==='channel_list_admission' && fields.version===1;
    const reason = listExpiry ? 'channel_list_wait_expired' : fields.kind;
    const count = listExpiry ? fields.expired : fields.count;
    if ((!listExpiry && event!=='admission_rejected') || typeof reason!=='string' ||
        typeof count!=='number' || !Number.isSafeInteger(count) || count<0) return [];
    const key = `${event}:${reason}`;
    const before = previous.get(key);
    previous.set(key,{at,count});
    if (at<start || (before && before.at>=end) || (listExpiry && before?.count===count)) return [];
    return [{source:event,reason,from:before?.at ?? null,at,cumulativeCount:count,
      delta:before && count>=before.count ? count-before.count : null}];
  });
  return {status:'available' as const,windowStart:start,windowEnd:end,
    perSecond:[...seconds.entries()].sort(([a],[b]) => a-b).map(([second,byLane]) => ({second,byLane})),
    admissionReasons:reasons ?? 'not available',
    admissionStageFailures:stages ?? 'not available',
    note:'k6 503 completions by lane and second. Server counter intervals can cross the window boundaries. Stage failures count failed admission operations, including detached work. Per-request reason attribution is not measured.'};
}
