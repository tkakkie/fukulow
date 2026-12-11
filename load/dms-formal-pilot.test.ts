import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { reportPilot } from './dms-formal-pilot.ts';
import { waitEdges, occupancyEdges } from './dms-formal-pool.ts';
import { poolLayoutManifest } from './dms-formal-pool-layout.ts';
import { execute } from './dms-formal-exec.ts';
import { scaledLoad } from './dms-formal-local.ts';
import { retainedAssignment } from './dms-formal-mix.ts';
import { rehearsalMark, rehearsalPatch, rehearsalSha } from './dms-formal-rehearsal.ts';
import { overheadTiming } from './dms-formal-timing.ts';
import { placementFixture } from './dms-formal-run-fixture.ts';
import { scaledSocketMember } from './dms-formal-scenarios.ts';

test('executor passes private seed environment explicitly without mutating the process environment',async()=>{
  const result=await execute({program:process.execPath,args:['-e',"process.stdout.write(process.env.DM_FORMAL_SEED||'missing')"],env:{...process.env,DM_FORMAL_SEED:'1'},timeout:1000});
  assert.equal(result.stdout,'1');assert.equal(process.env.DM_FORMAL_SEED,undefined);
});
for(const fault of ['none','errors','dropped','log','metrics','restart','image','resources','pool','pool-layout','missing-shard','comparison-input','offered','o5-lane','o5-round','o5-between-rounds','o5-overdue','rehearsal-B','rehearsal-C','rehearsal-layout','rehearsal-restore'])test('pilot headroom/evidence diagnostic: '+fault,async t=>{
  const dir=mkdtempSync(tmpdir()+'/ohmac-pilot-test-');t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const rehearsal=fault.startsWith('rehearsal-');
  const arm=fault==='rehearsal-C'||fault==='rehearsal-layout'?'C':'B';
  const machine='a'.repeat(64),id='1'.repeat(64);
  const host={machine,kernel:'linux test x64'};
  const core=rehearsal?30:10;
  const from=1800000000000,to=from+core*1000,epoch=from-30000;
  const save=(name:string,value:unknown)=>writeFileSync(dir+'/'+name,JSON.stringify(value));
  if (!fault.endsWith('-layout') && (!rehearsal || arm==='C')) save(poolLayoutManifest,{poolLayout:rehearsal?'split':'single'});
  const log=(name:string,manifest:string,content:string)=>{writeFileSync(dir+'/'+name,content);save(manifest,{bytes:Buffer.byteLength(content),complete:fault!=='log',startedAt:from-1000,endedAt:to+1000});};
  const load=scaledLoad(rehearsal?'1/25':'1/50');
  const generator={k6:'k6',...(rehearsal?{host}:{})};
  const context=rehearsal?{...rehearsalMark,arm,ubuntuMachine:machine,sha:rehearsalSha,patchSha256:rehearsalPatch}:{};
  save('overhead-context.json',{pilot:!rehearsal && fault!=='comparison-input',arm:'C',target:'local',label:'MAC-RELATIVE',epoch,sha:'sha',expectedImage:'image',window:{from,to},loadScale:load.factor,load,generator:{settings:overheadTiming(true,core),host},generatorBefore:generator,generatorAfter:generator,...context});
  if(rehearsal) {
    save('overhead-restore.json',{snapshot:'snapshot',expectedSnapshot:fault==='rehearsal-restore'?'other':'snapshot',
      placement:{space:placementFixture('server'),copy:placementFixture('server')}});
    save('drain.json',{failed:0});
  }
  save('exits.json',Array.from({length:fault==='missing-shard'?10:11},(_,shard)=>({shard,code:0})));
  const pool=Array.from({length:core+2},(_,i)=>({timestamp:new Date(from-1000+i*1000).toISOString(),fields:{event:'pool_stats',version:1,coverage:'application_after_connect',uncovered_paths:'startup_connect,migration_commands',interval_ms:1000,sample_sequence:i+1,sample_elapsed_ms:1000,in_use:1,idle:31,waiting:0,...Object.fromEntries(['success','timeout','closed','io','database','other','cancelled'].map(key=>['acquire_'+key,key==='success'?i*100:0])),...Object.fromEntries(waitEdges.map(edge=>['wait_le_'+edge+'_us',i*100])),wait_count:i*100,...Object.fromEntries(occupancyEdges.map(edge=>['occupancy_le_'+edge,edge>=1?i+1:0])),occupancy_count:i+1}}));
  for(const role of ['app','db']) {
    const appRows=rehearsal && arm==='C'?pool.flatMap(p=>['general','send_preflight','send_admitted']
      .map(label=>({...p,fields:{...p.fields,version:3,pool:label,checkout_in_use:1,checkout_in_use_peak:1,
        acquire_in_flight_peak:1,sample_started_unix_ms:Date.parse(p.timestamp),peak_counts_valid:true,watermark_bins_json:'{}'}}))):pool;
    const appLog=fault==='pool'||(rehearsal && arm==='B')?'app started':appRows.map(p=>JSON.stringify(p)).join('\n');
    log(role+'.log',role+'-log-retention.json',role==='app'?appLog:'db log');
    const observation={image:fault==='image'?'other':'image',revision:rehearsal?rehearsalSha:'sha',...(rehearsal?{host,identity:{id},proxy:{id},
      placement:{service:placementFixture('server'),proxy:placementFixture('server')}}:{})};save('overhead-observation-'+role+'.json',{before:observation,after:observation});
    writeFileSync(dir+'/resources-'+role+'.jsonl',Array.from({length:fault==='resources'?9:core},(_,i)=>JSON.stringify({at:from+i*1000,intervalMs:1000,cpu:1,rssKiB:10,identity:{id:'same'}})).join('\n'));
  }
  for(let shard=0;shard<11;shard++) {
    const prefix='shard-'+shard+'/';mkdirSync(dir+'/'+prefix);log(prefix+'run.log',prefix+'run.log-retention.json','generator log');
    const dropped=fault==='dropped'?1:0;
    const expected=rehearsal?(shard===10?{first:90,deep:90}:{send:360,resolve:2,create:1,renew:1}):shard===10?{first:25,deep:25}:{send:fault==='offered'?99:100,resolve:1};
    const points=[{type:'Point',metric:'dm_errors',data:{value:fault==='errors'?1:0,time:new Date(from-1000).toISOString(),tags:{}}},{type:'Point',metric:'dropped_iterations',data:{value:dropped,time:new Date(to-500).toISOString(),tags:{}}},...Object.entries(expected).map(([shape,value])=>({type:'Point',metric:'dm_offered',data:{value,time:new Date(to-500).toISOString(),tags:{shape}}}))];
    if(shard<10)for(let i=0;i<load.socketsPerOrganization;i++) {
      const member=scaledSocketMember(i,load.socketsPerOrganization,load.sendersPerOrganization), retained=retainedAssignment(member);
      if(fault==='o5-round' && shard===0 && member===0)continue;
      const at=fault==='o5-between-rounds'?to-33000:fault==='o5-overdue' && shard===0 && member===0?to-33001:from+1000;
      const lanes=['due','delta','coverage','browse','recovery',retained?'held':'recovery-exhausted'];
      if(fault==='o5-lane' && shard===0 && member===1)lanes.pop();
      points.push(...lanes.map((lane,index)=>({type:'Point',metric:'dm_o5_round_start_ms',data:{
        value:at,time:new Date(at+index).toISOString(),tags:{member:String(member),retained:String(retained),lane,scenario:'sockets'},
      }})));
    }
    writeFileSync(dir+'/'+prefix+'metrics.json',fault==='metrics'?'truncated':points.map(p=>JSON.stringify(p)).join('\n'));
    save(prefix+'summary.json',{...(rehearsal?{label:'UBUNTU-RELATIVE'}:{}),state:{testRunDurationMs:to-epoch},metrics:{dm_errors:{values:{count:fault==='errors'?1:0}},dropped_iterations:{values:{count:dropped}}}});
    const containerId=shard.toString(16).repeat(64);
    if(rehearsal)save(prefix+'placement.json',placementFixture('client',containerId));
    save(prefix+'container.json',{id:containerId,image:'k6',startedAt:epoch-1000,createdAt:epoch-2000,restarts:fault==='restart'?1:0,exit:0});
  }
  const report=rehearsal?await reportPilot(dir,'UBUNTU-RELATIVE',{arm,image:'image',machine,core}):await reportPilot(dir);
  assert.equal(report.label,rehearsal?rehearsalMark.label:'MAC-RELATIVE');
  assert.equal(report.acceptance,false);
  assert.equal(report.pilot,!rehearsal);
  const sustained=['none','o5-between-rounds','rehearsal-B','rehearsal-C'].includes(fault);
  assert.equal(report.sustained,sustained,report.reasons.join(';'));
  if(sustained){assert.equal(report.zeroDroppedArrivals,true);assert.equal(report.zeroErrors,true);assert.equal(report.completeEvidence,true);}
  else if(fault.endsWith('-layout'))assert.deepEqual(report.reasons,['Missing or invalid expected pool layout']);
  else if(fault.startsWith('o5-'))assert.deepEqual(report.reasons,[
    'Organization 0: Member '+(fault==='o5-lane'?1:0)+' missing O5 cadence or adopted lanes',
  ]);
});
