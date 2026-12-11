import { setTimeout as delay } from 'node:timers/promises';
import type { RecordFailure } from './c-fail-fast.ts';
import { multiSender, multiWriter } from './multi-channel-sql.ts';
import { accessChannelCount, channels } from './paired-rules.ts';
import { org } from './sql.ts';
import type { Point } from './model.ts';
import type { Session } from './database.ts';

export type Lock = {
  pid: number; locktype: string; mode: string; granted: boolean;
  relation: string | null; page: number | null; tuple: number | null;
  classid: number | null; objid: number | null; objsubid: number | null;
  transactionid: string | null; virtualxid: string | null; key: string | null;
};
type Activity = { pid: number; application: string; state: string; waitEventType: string | null; waitEvent: string | null; blockers: number[] };
export type LockSample = { at: number; activity: Activity[]; locks: Lock[] };

export const lockReviewSql = `
WITH keys AS (
  SELECT '#135/'||g AS label,hashtextextended(${org}::text||'/'||md5('channel-'||g)::uuid::text,135) AS key
  FROM generate_series(1,${channels}) g
  UNION ALL SELECT '#142',hashtextextended(${org}::text,142)
), activity AS MATERIALIZED (
  SELECT pid,application_name AS application,state,wait_event_type AS "waitEventType",wait_event AS "waitEvent",
    pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
  WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid()
), locks AS (
  SELECT l.pid,l.locktype,l.mode,l.granted,l.relation::regclass::text AS relation,l.page,l.tuple,
    l.classid,l.objid,l.objsubid,l.transactionid::text,l.virtualxid,k.label AS key
  FROM pg_locks l JOIN activity a USING (pid)
  LEFT JOIN keys k ON l.locktype='advisory' AND l.objsubid=1
    AND l.classid::bigint=((k.key>>32)&4294967295) AND l.objid::bigint=(k.key&4294967295)
)
SELECT json_build_object('at',extract(epoch FROM clock_timestamp())*1000,
  'activity',(SELECT coalesce(json_agg(a),'[]') FROM activity a),
  'locks',(SELECT coalesce(json_agg(l),'[]') FROM locks l));`;

export async function observeLocks<T>(observer: Pick<Session, 'query'>, samples: LockSample[], work: () => Promise<T>,
    onSample?: (sample: LockSample) => void) {
  let finished = false;
  const collect = async () => {
    while (!finished) {
      const sample = JSON.parse(await observer.query(lockReviewSql)) as LockSample;
      samples.push(sample);
      onSample?.(sample);
      if (!finished) await delay(10);
    }
  };
  const measure = async () => {
    try { return await work(); }
    finally { finished = true; }
  };
  const [, result] = await Promise.all([collect(), measure()]);
  return result;
}
const writeBlockingModes = new Set(['ShareLock', 'ShareRowExclusiveLock', 'ExclusiveLock', 'AccessExclusiveLock']);

export function reviewLocks(samples: LockSample[], point: Point, probe: 'single' | 'ten' | 'gc',
    fail: RecordFailure) {
  if (!samples.length || samples.some((s, i) => !Number.isFinite(s.at) || i > 0 && s.at < samples[i - 1].at ||
    !Array.isArray(s.activity) || !Array.isArray(s.locks) || s.activity.some(a => !Array.isArray(a.blockers)))) {
    throw new Error(`missing, partial or reordered ${probe} lock evidence`);
  }
  const writer = probe === 'single' ? 'unread-grant' : probe === 'ten' ? multiWriter : 'unread-gc-writer';
  const senders = probe === 'single' ? ['unread-sender'] : probe === 'ten'
    ? Array.from({ length: channels }, (_, i) => multiSender(i + 1)) : ['unread-gc-sender'];
  const allowed = new Set([writer, ...senders, ...(probe === 'gc' ? ['unread-gc-reader', 'unread-gc-marker'] : [])]);
  const writerKeys = new Set<string>();
  const blockers = new Set<string>();
  const waits = new Map<string, number[]>();
  let unresolved = false;
  const add = (app: string, lock: Lock, at: number) => {
    const key = `${app}/${lock.locktype}/${lock.key ?? lock.relation ?? ''}/${lock.mode}`;
    blockers.add(key);
    const times = waits.get(key) ?? [];
    times.push(at);
    waits.set(key, times);
  };
  for (const sample of samples) {
    if (sample.activity.some(a => !Number.isSafeInteger(a.pid) || a.pid <= 0 || typeof a.application !== 'string' ||
      typeof a.state !== 'string' || !['string', 'object'].includes(typeof a.waitEvent) ||
      !['string', 'object'].includes(typeof a.waitEventType) || a.blockers.some(pid => !Number.isSafeInteger(pid)))) {
      throw new Error(`partial ${probe} activity sample`);
    }
    const byPid = new Map(sample.activity.map(a => [a.pid, a]));
    const matchedWaiters = new Set<number>();
    for (const a of sample.activity) {
      if (a.state !== 'idle' && !allowed.has(a.application) ||
          a.blockers.some(pid => !allowed.has(byPid.get(pid)?.application ?? ''))) {
        throw new Error(`out-of-scope activity in ${probe} lock capture: ${JSON.stringify(a)}`);
      }
    }
    for (const lock of sample.locks) {
      const activity = byPid.get(lock.pid);
      if (!activity || typeof lock.mode !== 'string' || typeof lock.granted !== 'boolean') {
        throw new Error(`partial ${probe} lock sample`);
      }
      if (lock.locktype === 'advisory') {
        const senderIndex = senders.indexOf(activity.application);
        const scopedWriterKey = lock.key === '#142' && lock.mode === 'ExclusiveLock' ||
          probe !== 'gc' && lock.mode === 'ShareLock' && lock.key?.startsWith('#135/') &&
          (accessChannelCount(point) === channels || lock.key === '#135/1');
        const scopedSenderKey = senderIndex >= 0 && lock.mode === 'ExclusiveLock' && lock.key === `#135/${senderIndex + 1}`;
        if (activity.application === writer ? !scopedWriterKey : !scopedSenderKey) {
          fail('unexpected advisory lock key or mode', { probe, lock, sample });
        }
        if (activity.application === writer && lock.granted && lock.key) writerKeys.add(lock.key);
      }
      if (lock.granted && lock.locktype === 'relation' && writeBlockingModes.has(lock.mode)) {
        add(activity.application, lock, sample.at);
      }
      if (lock.granted || !activity.blockers.length) continue;
      for (const pid of activity.blockers) {
        const held = sample.locks.filter(l => l.pid === pid && l.granted && sameLock(l, lock));
        for (const blocker of held) {
          add(byPid.get(pid)!.application, blocker, sample.at);
          matchedWaiters.add(lock.pid);
        }
      }
    }
    if (sample.activity.some(a => a.blockers.length && !matchedWaiters.has(a.pid))) unresolved = true;
  }
  const expected = ['#142', ...Array.from({ length: probe === 'gc' ? 0 : accessChannelCount(point) },
    (_, i) => `#135/${i + 1}`)];
  const missing = expected.filter(key => !writerKeys.has(key));
  // The observer can miss a lock or a row-lock conflict between polls.
  const observedWait = samples.some(sample => sample.activity.some(a => a.blockers.length));
  const missingProof = [...missing.map(key => `unobserved ${key}`),
    ...(probe !== 'gc' && !observedWait ? ['sender blocker PID was not observed'] : []),
    ...(unresolved ? ['wait could not be tied to a sampled lock key/mode'] : [])];
  const spans = Object.fromEntries([...waits].map(([key, times]) => [key, times.at(-1)! - times[0]]));
  return { probe, missingProof, blockers: [...blockers].sort(), spans };
}

function sameLock(a: Lock, b: Lock) {
  return (['locktype', 'relation', 'page', 'tuple', 'classid', 'objid', 'objsubid', 'transactionid', 'virtualxid'] as const)
    .every(key => a[key] === b[key]);
}

export function compareLocks(eager: ReturnType<typeof reviewLocks>, candidate: ReturnType<typeof reviewLocks>,
    eagerHold: { upper: number }, candidateHold: { lower: number }) {
  if (eager.probe !== candidate.probe) throw new Error('unmatched lock probe');
  return [
    ...candidate.blockers.filter(key => !eager.blockers.includes(key)).map(key => `new blocking lock ${key}`),
    ...candidate.blockers.filter(key => key in eager.spans && candidate.spans[key] > eager.spans[key])
      .map(key => `longer observed blocking span ${key}`),
    ...(candidateHold.lower > eagerHold.upper ? ['longer #135 blocking hold bracket'] : []),
  ];
}
