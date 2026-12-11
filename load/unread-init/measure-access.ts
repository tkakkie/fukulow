import type { CControl } from './c-control.ts';
import type { cProbeTransactions } from './c-limits.ts';
import type { Session, Database } from './database.ts';
import { begin, barrier, sender, stats, mutation, revoke } from './sql.ts';
import type { Point } from './model.ts';
import { documents, type Plan } from './plans.ts';
import { clockStart, clockEnd, timedSender } from './sender-timing.ts';
import { captureRuntimeRole, type FunctionTracking } from './runtime-role.ts';
import { enableFrontierTracking, frontierSnapshot } from './frontier-evidence.ts';
import { observeLocks, type LockSample } from './c-lock-review.ts';
import { databaseIoSql } from './c-accounting.ts';
import type { RecordFailure } from './c-fail-fast.ts';

type Stats=Record<string,Record<string,number>>;
type BackendWal = { wal_bytes: number; wal_fpi: number; wal_records: number };
const stamp = (name: string) => `SELECT extract(epoch FROM clock_timestamp())*1000 AS ${name} \\gset\n`;

export async function measureAccess(db: Database, name: string, writer: Session, p: Point, paired: boolean,
    tracking: FunctionTracking | null, tableStats = stats,
    bounds?: { tx: ReturnType<typeof cProbeTransactions>; control: CControl; accessPhase?: string; fail?: RecordFailure }) {
  const send = db.open(name);
  const observer = db.open(name, 'postgres');
  try {
    await Promise.all([writer.query(`SET application_name='unread-grant';`),send.query(`SET application_name='unread-sender';`),observer.query(`SET application_name='unread-observer';`)]);
    const [role, senderRole] = await Promise.all([
      captureRuntimeRole(writer, 'writerReader', tracking), captureRuntimeRole(send, 'sender', tracking),
    ]);
    // Fail-closed RLS control before any context is supplied.
    const unscoped = await writer.query('SELECT count(*) FROM channels;');
    if (unscoped !== '0') {
      if (bounds?.fail && /^\d+$/.test(unscoped)) bounds.fail('RLS exposed Channels without scope', { unscoped });
      throw new Error('RLS missing-context failure');
    }
    const before=JSON.parse(await observer.query(tableStats)) as Stats;
    const frontierBefore = tracking === 'pl' ? await frontierSnapshot(observer) : undefined;
    const writerPid = paired ? Number(await writer.query('SELECT pg_backend_pid();')) : 0;
    const backendWal = async (): Promise<BackendWal> => {
      const wal = JSON.parse(await observer.query(`SELECT to_jsonb(w) FROM pg_stat_get_backend_wal(${writerPid}) w;`)) as BackendWal;
      if (![wal.wal_bytes, wal.wal_fpi, wal.wal_records].every(Number.isSafeInteger)) throw new Error('missing writer WAL statistics');
      return wal;
    };
    const walBefore = paired ? await backendWal() : undefined;
    const bufferSql = bounds ? databaseIoSql : `SELECT json_build_object('hit',blks_hit,'read',blks_read) FROM pg_stat_database WHERE datname=current_database();`;
    const bufferBefore=JSON.parse(await observer.query(bufferSql)) as {hit:number;read:number;tempFiles:number;tempBytes:number};
    const lsn=await observer.query('SELECT pg_current_wal_lsn();');
    const lockTimes = paired
      ? JSON.parse(await writer.query(`${begin}\n${stamp('before_lock')}${barrier(true)}\nSELECT json_build_array(:before_lock,extract(epoch FROM clock_timestamp())*1000);`)) as number[]
      : undefined;
    if (!paired) await writer.query(`${begin}${barrier(true)}`);
    const senderPromise=send.query(`${timedSender(sender, bounds?.tx.sender)}\nSELECT pg_stat_force_next_flush();`);
    void senderPromise.catch(()=>{}); // Keep early SQL failures handled until the paired await.
    // Observe the sender actually waiting before starting the grant. This is a
    // controlled worst-case overlap, not a random natural-contention estimate.
    let observedWait=false;
    for(let attempt=0;attempt<100;attempt++) {
      if(await observer.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND application_name='unread-sender' AND wait_event='advisory');`)==='t'){observedWait=true;break;}
      await new Promise(r=>setTimeout(r,2));
    }
    if(!observedWait)throw new Error('sender failed to reach grant barrier');
    const reviewSamples: LockSample[] = [];
    bounds?.control.stage(bounds.accessPhase ?? 'single-channel-access');
    const statements=p.operation==='regrant'?[revoke,mutation(p)]:[mutation(p)];
    const commitStart = paired ? stamp('before_commit') : '';
    const commitTimes = paired ? `SELECT json_build_object('commit',json_build_array(:before_commit,extract(epoch FROM clock_timestamp())*1000));` : '';
    const accessTimeout = bounds?.tx.accessStatementSetting;
    const restoreTimeout = bounds?.tx.endAccess;
    const grant = () => writer.query(`${accessTimeout ? accessTimeout + '\n' : ''}${clockStart}\n${statements.map(s=>`EXPLAIN (ANALYZE,BUFFERS,WAL,FORMAT JSON) ${s.replace(/;$/,'')};`).join('\n')}\n${restoreTimeout ? restoreTimeout + '\n' : ''}${commitStart}COMMIT;\n${clockEnd}\n${commitTimes}\nSELECT pg_stat_force_next_flush();`);
    const lockSamples:unknown[]=[];
    let lastEvidence = -Infinity;
    const grantPromise = bounds ? observeLocks(observer, reviewSamples, grant, sample => {
      if (performance.now() - lastEvidence < 1000) return;
      bounds.control.evidence(sample);
      lastEvidence = performance.now();
    }) : (async () => {
      let finished = false;
      const result = grant().finally(() => { finished = true; });
      void result.catch(() => {});
      do {
        lockSamples.push(JSON.parse(await observer.query(`SELECT json_build_object('at',clock_timestamp(),'activity',(SELECT json_agg(a) FROM (SELECT pid,application_name,state,wait_event_type,wait_event,pg_blocking_pids(pid) blockers FROM pg_stat_activity WHERE datname=current_database() AND application_name IN ('unread-grant','unread-sender')) a),'locks',(SELECT json_agg(l) FROM (SELECT pid,locktype,mode,granted,relation::regclass::text relation,classid,objid FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())) l));`)));
        if (!finished) await new Promise(r => setTimeout(r, 10));
      } while (!finished);
      return result;
    })();
    const [grantText,senderText]=await Promise.all([grantPromise,senderPromise]);
    const grantDocs=documents(grantText),plans=grantDocs.filter(Array.isArray).map(a=>(a as Plan[])[0]);
    const latencyMs=(grantDocs.find(d=>!Array.isArray(d)) as {latency_ms:number}).latency_ms;
    const senderMs=(documents(senderText).find(d=>!Array.isArray(d)) as {latency_ms:number}).latency_ms;
    // Flush request was issued by each writer after commit; clear observer's
    // statistics snapshot before reading the per-table totals.
    await observer.query('SELECT pg_stat_clear_snapshot();');
    const after=JSON.parse(await observer.query(tableStats)) as Stats;
    const walAfter = paired ? await backendWal() : undefined;
    const frontier = frontierBefore && { trackFunctions: role.trackFunctions, before: frontierBefore, after: await frontierSnapshot(observer) };
    const writerWal = walBefore && walAfter && {
      bytes: walAfter.wal_bytes - walBefore.wal_bytes,
      fpi: walAfter.wal_fpi - walBefore.wal_fpi,
      records: walAfter.wal_records - walBefore.wal_records,
    };
    if (writerWal && (writerWal.bytes <= 0 || writerWal.fpi < 0 || writerWal.records <= 0)) throw new Error('writer WAL statistics did not advance');
    const commit = (grantDocs.find(doc => typeof doc === 'object' && doc !== null && 'commit' in doc) as { commit: number[] } | undefined)?.commit;
    const holdMs = lockTimes && commit && { lower: commit[0] - lockTimes[1], upper: commit[1] - lockTimes[0] };
    if (paired && (!holdMs || ![holdMs.lower, holdMs.upper].every(Number.isFinite)
      || holdMs.lower < 0 || holdMs.upper < holdMs.lower)) throw new Error('invalid #135 hold bracket');
    const deltas:Stats={};let rows=0;
    for(const table of Object.keys(before)){deltas[table]={};for(const key of ['insert','update','delete']){const n=after[table][key]-before[table][key];deltas[table][key]=n;rows+=n;}}
    const bufferAfter=JSON.parse(await observer.query(bufferSql)) as typeof bufferBefore;
    const bufferWindow={hit:bufferAfter.hit-bufferBefore.hit,read:bufferAfter.read-bufferBefore.read,
      ...(bounds && { tempFiles: bufferAfter.tempFiles - bufferBefore.tempFiles, tempBytes: bufferAfter.tempBytes - bufferBefore.tempBytes })};
    const walBytes=Number(await observer.query(`SELECT pg_wal_lsn_diff(pg_current_wal_lsn(),'${lsn}');`));
    if (bounds && (![...Object.values(bufferWindow), walBytes].every(n => Number.isSafeInteger(n) && n >= 0))) {
      throw new Error('invalid access buffers, temp I/O or cluster WAL window');
    }
    return { latencyMs, senderMs, role, senderRole, frontier, deltas, rows, plans, bufferWindow, walBytes, observedWait,
      lockSamples: bounds ? reviewSamples : lockSamples, ...(bounds && { reviewSamples }), writerWal, holdMs };
  } catch (error) {
    bounds?.control.abort(error);
    // Closing the writer releases the barrier if the sender is still waiting.
    await writer.close();
    throw error;
  } finally {
    await Promise.allSettled([send.close(), observer.close()]);
  }
}

export async function measureWriterFrontier(db: Database, seed: string, point: Point) {
  const name = 'frontier_trial';
  db.clone(name, seed);
  try {
    enableFrontierTracking(db, name);
    const writer = db.open(name);
    try {
      const { frontier, latencyMs } = await measureAccess(db, name, writer, point, true, 'pl');
      if (!frontier) throw new Error('missing frontier path evidence: writer');
      return { ...frontier, latencyMs };
    } finally {
      await writer.close();
    }
  } finally {
    db.drop(name);
  }
}
