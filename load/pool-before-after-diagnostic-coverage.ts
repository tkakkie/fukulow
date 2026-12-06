import type { Arm } from './pool-before-after-summary.ts';
import { unavailable } from './pool-before-after-diagnostic-linux.ts';
import { waitFields, type AppLog } from './pool-before-after-diagnostic-logs.ts';

type Source = {
  event: 'pool_stats' | 'channel_list_admission';
  version: number;
  pool?: 'general' | 'send_admitted';
  fields: readonly string[];
};
type Coverage = {status: 'available'; source: Source; scope: string} | {status: typeof unavailable; reason: string};
type Flows = {
  send: Record<'channelLaneWait' | 'preparation' | 'globalAdmissionWait' | 'writerPoolCheckoutWait' | 'admittedTransactionHold', Coverage>;
  channelList: Record<'listAdmissionWait' | 'dbCheckoutWait' | 'listSqlHold', Coverage>;
  signIn: Record<'passwordAdmissionWait' | 'hashTime' | 'dbCheckoutWait' | 'transactionHold', Coverage>;
};

const missing = (reason: string): Coverage => ({status:unavailable,reason});
const noTiming = (arm: string) => missing(`No stage timing emitted by ${arm}.`);
const poolCheckout = (pool: NonNullable<Source['pool']>, scope: string): Coverage => ({
  status:'available',source:{event:'pool_stats',version:3,pool,fields:waitFields},scope,
});
const generalCheckout = poolCheckout('general',
  'Shared pool-level cumulative acquire-wait histogram, including lists, sign-ins and other application work. No flow or request attribution.');
const a = noTiming('A at cac02bda');
const b = noTiming('B at 956f91e');
const noPoolStats = missing('B at 956f91e uses a shared pool and emits no checkout wait histogram.');

export const stageCoverage: Record<Arm, Flows> = {
  B:{
    send:{channelLaneWait:b,preparation:missing('B at 956f91e has no separate pre-admission preparation stage.'),
      globalAdmissionWait:b,writerPoolCheckoutWait:noPoolStats,admittedTransactionHold:b},
    channelList:{listAdmissionWait:missing('B at 956f91e has no separate Channel-list admission gate.'),
      dbCheckoutWait:noPoolStats,listSqlHold:b},
    signIn:{passwordAdmissionWait:b,hashTime:b,dbCheckoutWait:noPoolStats,transactionHold:b},
  },
  A:{
    send:{channelLaneWait:a,preparation:a,globalAdmissionWait:a,
      writerPoolCheckoutWait:poolCheckout('send_admitted',
        'Send-only pool-level cumulative acquire-wait histogram. Includes unsuccessful and cancelled checkouts. No per-request attribution.'),
      admittedTransactionHold:a},
    channelList:{
      listAdmissionWait:{status:'available',source:{event:'channel_list_admission',version:1,
        fields:[...waitFields,'running_peak','waiting_peak','admitted_immediate','admitted_after_wait',
          'cancelled_waiters','granted_then_dropped','expired']},
        scope:'Channel-list aggregate cumulative wait histogram for queued exits, including cancellations and expirations. Peaks are per reporting interval. No per-request attribution.'},
      dbCheckoutWait:generalCheckout,listSqlHold:a,
    },
    signIn:{passwordAdmissionWait:a,hashTime:a,
      dbCheckoutWait:missing('The general pool histogram is shared; A emits no sign-in-specific checkout timing.'),
      transactionHold:a},
  },
};

export const stageCoverageMetadata = {
  stageCoverage,
  attributionRule:'For stages marked not available: not measured; no cause attributed.',
  stageSampleNote:'Histograms and counters are cumulative from process startup, including pre-window observations. Samples are read as logged. Peaks cover their reporting interval.',
  stageCoverageNotes:{
    B:'Legacy send admission rejections (scope) and work deadlines (operation) are outcome events. Pool timeout logs are shared across flows.',
    A:'Admission rejections (kind, count), work deadlines (operation), and pool occupancy are supporting signals. Rejections and deadlines count outcomes. Occupancy measures concurrency. The send_preflight histogram covers preflight DB checkouts.',
  },
  supportingReadouts:{
    channelLaneWait:'Refusals by Channel scope count outcomes.',
    preparation:'A reports preparation refusals and preflight DB checkout separately. Neither times preparation.',
    globalAdmissionWait:'Refusals by global scope count outcomes.',
    admittedTransactionHold:'Message INSERT execution plus point-in-time transaction/query ages for matching last statements.',
    listSqlHold:'Channel-list count statement execution includes both Organizations. The list transaction may run other SQL.',
    passwordAdmissionWait:'A records password admission refusals.',
    hashTime:'Client request timings and app CPU provide context only.',
    signInDbCheckoutAndHold:'Account lookup and Account Session INSERT execution plus last-statement ages. A general pool wait is shared.',
  },
};

export function summarizeStages(arm: Arm, events: readonly AppLog[] = [], start = 0, end = -1) {
  return Object.fromEntries(Object.entries(stageCoverage[arm]).map(([flow,stages]) => [flow,
    Object.fromEntries(Object.entries(stages).map(([stage,coverage]: [string,Coverage]) => {
      if (coverage.status === unavailable) return [stage,unavailable];
      const {event,version,pool,fields} = coverage.source;
      const samples = events.flatMap(row => {
        if (row.event !== event || row.fields.version !== version || row.fields.pool !== pool) return [];
        const at = typeof row.fields.sample_started_unix_ms === 'number' ? row.fields.sample_started_unix_ms : row.at;
        if (at < start || at > end || !fields.every(field => typeof row.fields[field] === 'number')) return [];
        return [{at,fields:Object.fromEntries(fields.map(field => [field,row.fields[field]]))}];
      });
      return [stage,samples.length ? {status:'available',samples} : {status:unavailable,reason:'No complete source samples in the generator window'}];
    })),
  ]));
}
