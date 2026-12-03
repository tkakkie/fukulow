import { Database, Session } from './database.ts';
import { begin,barrier,sender,stats,mutation,revoke,org,member,baselineRows } from './sql.ts';
import type { Point,Sample } from './model.ts';
import { documents, type Plan } from './plans.ts';
import { measureReads, type PairedReads } from './reads.ts';
export { documents } from './plans.ts';
const clockStart=`SELECT clock_timestamp() AS started \\gset`;
const clockEnd=`SELECT json_build_object('latency_ms',extract(epoch FROM clock_timestamp()-:'started'::timestamptz)*1000);`;
type Stats=Record<string,Record<string,number>>;
type BackendWal = { wal_bytes: number; wal_fpi: number; wal_records: number };
const stamp = (name: string) => `SELECT extract(epoch FROM clock_timestamp())*1000 AS ${name} \\gset\n`;
export const senderBaselineMethod = 'In a disposable clone, one untimed sender transaction commits in the same session before the timed uncontended sender commit.';
export async function measure(db:Database,name:string,p:Point,variant:string,repeat:number,paired?:PairedReads) {
  // Preserve an actual COMMIT baseline without deleting a retained creation or rewinding its counter.
  const baselineName = name + '_baseline';
  db.clone(baselineName, name);
  const baseline = new Session(db.name, baselineName);
  let senderBaselineMs: number;
  try {
    await baseline.query(`${begin}${sender.replaceAll('sender-probe','warmup-probe')} COMMIT;`);
    const output = documents(await baseline.query(`${clockStart}\n${begin}${sender} COMMIT;\n${clockEnd}`));
    senderBaselineMs = (output.at(-1) as { latency_ms: number }).latency_ms;
  } finally {
    await baseline.close();
    db.drop(baselineName);
  }
  const writer=new Session(db.name,name),send=new Session(db.name,name),observer=new Session(db.name,name,'postgres');
  let baselineReader: Session | undefined;
  try {
    await Promise.all([writer.query(`SET application_name='unread-grant';`),send.query(`SET application_name='unread-sender';`),observer.query(`SET application_name='unread-observer';`)]);
    const role=JSON.parse(await writer.query(`SELECT json_build_object('user',current_user,'bypass',rolbypassrls,'super',rolsuper,'owns',(SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace AND relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user))) FROM pg_roles WHERE rolname=current_user;`));
    if(role.user!=='fukulow_app'||role.bypass||role.super||Number(role.owns)!==0)throw new Error('app role is privileged');
    // Fail-closed RLS control before any context is supplied.
    if(await writer.query('SELECT count(*) FROM channels;')!=='0')throw new Error('RLS missing-context failure');
    const before=JSON.parse(await observer.query(stats)) as Stats;
    const writerPid = paired ? Number(await writer.query('SELECT pg_backend_pid();')) : 0;
    const backendWal = async (): Promise<BackendWal> => {
      const wal = JSON.parse(await observer.query(`SELECT to_jsonb(w) FROM pg_stat_get_backend_wal(${writerPid}) w;`)) as BackendWal;
      if (![wal.wal_bytes, wal.wal_fpi, wal.wal_records].every(Number.isSafeInteger)) throw new Error('missing writer WAL statistics');
      return wal;
    };
    const walBefore = paired ? await backendWal() : undefined;
    const bufferBefore=JSON.parse(await observer.query(`SELECT json_build_object('hit',blks_hit,'read',blks_read) FROM pg_stat_database WHERE datname=current_database();`)) as {hit:number;read:number};
    const lsn=await observer.query('SELECT pg_current_wal_lsn();');
    const lockTimes = paired
      ? JSON.parse(await writer.query(`${begin}\n${stamp('before_lock')}${barrier(true)}\nSELECT json_build_array(:before_lock,extract(epoch FROM clock_timestamp())*1000);`)) as number[]
      : undefined;
    if (!paired) await writer.query(`${begin}${barrier(true)}`);
    const senderPromise=send.query(`${clockStart}\n${begin}${sender} COMMIT;\n${clockEnd}\nSELECT pg_stat_force_next_flush();`);
    void senderPromise.catch(()=>{}); // Keep early SQL failures handled until the paired await.
    // Observe the sender actually waiting before starting the grant. This is a
    // controlled worst-case overlap, not a random natural-contention estimate.
    let observedWait=false;
    for(let attempt=0;attempt<100;attempt++) {
      if(await observer.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND application_name='unread-sender' AND wait_event='advisory');`)==='t'){observedWait=true;break;}
      await new Promise(r=>setTimeout(r,2));
    }
    if(!observedWait)throw new Error('sender failed to reach grant barrier');
    let finished=false;
    const statements=p.operation==='regrant'?[revoke,mutation(p)]:[mutation(p)];
    const commitStart = paired ? stamp('before_commit') : '';
    const commitTimes = paired ? `SELECT json_build_object('commit',json_build_array(:before_commit,extract(epoch FROM clock_timestamp())*1000));` : '';
    const grantPromise=writer.query(`${clockStart}\n${statements.map(s=>`EXPLAIN (ANALYZE,BUFFERS,WAL,FORMAT JSON) ${s.replace(/;$/,'')};`).join('\n')}\n${commitStart}COMMIT;\n${clockEnd}\n${commitTimes}\nSELECT pg_stat_force_next_flush();`).finally(()=>{finished=true;});
    void grantPromise.catch(()=>{});
    const lockSamples:unknown[]=[];
    do {
      lockSamples.push(JSON.parse(await observer.query(`SELECT json_build_object('at',clock_timestamp(),'activity',(SELECT json_agg(a) FROM (SELECT pid,application_name,state,wait_event_type,wait_event,pg_blocking_pids(pid) blockers FROM pg_stat_activity WHERE datname=current_database() AND application_name IN ('unread-grant','unread-sender')) a),'locks',(SELECT json_agg(l) FROM (SELECT pid,locktype,mode,granted,relation::regclass::text relation,classid,objid FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())) l));`)));
      if(!finished)await new Promise(r=>setTimeout(r,10));
    }while(!finished);
    const [grantText,senderText]=await Promise.all([grantPromise,senderPromise]);
    const grantDocs=documents(grantText),plans=grantDocs.filter(Array.isArray).map(a=>(a as Plan[])[0]);
    const latencyMs=(grantDocs.find(d=>!Array.isArray(d)) as {latency_ms:number}).latency_ms;
    const senderMs=(documents(senderText).find(d=>!Array.isArray(d)) as {latency_ms:number}).latency_ms;
    // Flush request was issued by each writer after commit; clear observer's
    // statistics snapshot before reading the per-table totals.
    await observer.query('SELECT pg_stat_clear_snapshot();');
    const after=JSON.parse(await observer.query(stats)) as Stats;
    const walAfter = paired ? await backendWal() : undefined;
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
    const bufferAfter=JSON.parse(await observer.query(`SELECT json_build_object('hit',blks_hit,'read',blks_read) FROM pg_stat_database WHERE datname=current_database();`)) as {hit:number;read:number};
    const bufferWindow={hit:bufferAfter.hit-bufferBefore.hit,read:bufferAfter.read-bufferBefore.read};
    const walBytes=Number(await observer.query(`SELECT pg_wal_lsn_diff(pg_current_wal_lsn(),'${lsn}');`));
    const initial=p.topics+(p.operation==='regrant'?1:0);
    const baselines=JSON.parse(await writer.query(`${begin}${baselineRows} COMMIT;`));
    if(await writer.query(`${begin} SELECT count(*) FROM channel_read_positions WHERE organization_id=${org} AND member_id=${member} AND initial_seq<>${initial}; COMMIT;`)!=='0')throw new Error('Channel baseline deferred or moved');
    const targetRows=Number(await writer.query(`${begin} SELECT count(*) FROM channel_read_positions WHERE organization_id=${org} AND member_id=${member}; COMMIT;`));
    const expectedTargetRows=['join','reactivate'].includes(p.operation)?Number(await writer.query(`${begin} SELECT count(*) FROM channels WHERE organization_id=${org}; COMMIT;`)):1;
    if(targetRows!==expectedTargetRows)throw new Error('missing grant-time Channel baseline');
    const topicRows=Number(await writer.query(`${begin} SELECT count(*) FROM topic_read_positions WHERE organization_id=${org} AND member_id=${member}; COMMIT;`));
    if(topicRows!==(variant!=='lazy'?targetRows*p.topics:0))throw new Error('unexpected Topic persistence');
    const affected=p.operation==='public'?p.members:targetRows;
    const expectedWrites=p.operation==='regrant'?(variant!=='lazy'?2*(p.topics+1):p.topics+2):affected*(variant!=='lazy'?p.topics+1:1);
    if(rows!==expectedWrites)throw new Error(`position statistics not flushed or unexpected writes: ${rows} != ${expectedWrites}`);
    if (paired) {
      for (const [table, expected] of [['channel_read_positions', affected], ['topic_read_positions', affected * p.topics]] as const) {
        const actual = deltas[table];
        if (actual?.insert !== expected || actual.update !== 0 || actual.delete !== (p.operation === 'regrant' ? expected : 0)) {
          throw new Error(`unexpected durable row changes for ${table}: ${JSON.stringify(actual)}`);
        }
      }
    }
    if (paired) baselineReader = new Session(db.name, name);
    const {oracle,reads,readPlans,readSession}=await measureReads(db,name,writer,p,initial,variant==='lazy',baselines,
      paired && baselineReader && { ...paired, baselineReader });
    return {sample:{...p,variant,repeat,latencyMs,walBytes,rows,buffers:bufferWindow.hit+bufferWindow.read,senderMs,senderBaselineMs,reads} satisfies Sample,
      oracle,role,deltas,plans,bufferWindow,observedWait,lockSamples,readPlans,writerWal,holdMs,readSession};
  } finally {await Promise.allSettled([writer.close(),send.close(),observer.close(),baselineReader?.close()]);}
}
