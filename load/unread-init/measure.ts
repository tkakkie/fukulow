import { Database, Session } from './database.ts';
import { begin,sender,org,member,baselineRows } from './sql.ts';
import type { Point,Sample } from './model.ts';
import { measureReads, type PairedReads } from './reads.ts';
import { warmSenderBaseline } from './sender-timing.ts';
import { captureRuntimeRole, type RuntimeRole } from './runtime-role.ts';
import { measureAccess } from './measure-access.ts';
export { documents } from './plans.ts';
export { senderBaselineMethod } from './sender-timing.ts';
export async function measure(db:Database,name:string,p:Point,variant:string,repeat:number,paired?:PairedReads) {
  // Preserve an actual COMMIT baseline without deleting a retained creation or rewinding its counter.
  const baselineName = name + '_baseline';
  db.clone(baselineName, name);
  const tracking = paired ? 'none' : null;
  const baseline = new Session(db.name, baselineName);
  let senderBaselineMs: number;
  const roles: Record<string, RuntimeRole> = {};
  try {
    roles.senderBaseline = await captureRuntimeRole(baseline, 'senderBaseline', tracking);
    senderBaselineMs = await warmSenderBaseline(baseline, sender);
  } finally {
    await baseline.close();
    db.drop(baselineName);
  }
  const writer = new Session(db.name, name);
  let baselineReader: Session | undefined;
  try {
    const { latencyMs, senderMs, role, senderRole, deltas, rows, plans, bufferWindow, walBytes, observedWait,
      lockSamples, writerWal, holdMs } = await measureAccess(db, name, writer, p, Boolean(paired), tracking);
    roles.writerReader = role;
    roles.sender = senderRole;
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
    if (paired) {
      baselineReader = new Session(db.name, name);
      roles.baselineSnapshotReader = await captureRuntimeRole(baselineReader, 'baselineSnapshotReader');
    }
    const {oracle,reads,readPlans,readSession}=await measureReads(db,name,writer,p,initial,variant==='lazy',baselines,
      paired && baselineReader && { ...paired, baselineReader });
    return {sample:{...p,variant,repeat,latencyMs,walBytes,rows,buffers:bufferWindow.hit+bufferWindow.read,senderMs,senderBaselineMs,reads} satisfies Sample,
      oracle,role,roles,deltas,plans,bufferWindow,observedWait,lockSamples,readPlans,writerWal,holdMs,readSession};
  } finally {await Promise.allSettled([writer.close(),baselineReader?.close()]);}
}
