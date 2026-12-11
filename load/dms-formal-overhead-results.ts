import { readFileSync, writeFileSync, mkdirSync, symlinkSync, existsSync, lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { checked, type Executor } from './dms-formal-exec.ts';
import { concurrentBrowsingReasons, type OfferedBucket } from './dms-formal-concurrency.ts';
import { productionPoolEvidence } from './dms-formal-pool.ts';
import { readExpectedPoolLayout } from './dms-formal-pool-layout.ts';
import { scaledLoad } from './dms-formal-local.ts';
import { macRelative, matchesUbuntuHost, ubuntuRelative } from './dms-formal-platform.ts';
import { ubuntuGeneratorAddress } from './dms-formal-network.ts';
import { overheadClasses, type OverheadArm } from './dms-formal-overhead.ts';
import { placementConditions, servicePlacementConditions } from './dms-formal-placement.ts';
import { rehearsalLabel } from './dms-formal-rehearsal.ts';
import { PlacementError } from './slice5/ubuntu-placement.ts';

export function retainedLog(path:string,manifest:{bytes?:number;complete?:boolean}) {
  try {
    const file=lstatSync(path);
    return manifest.complete===true && typeof manifest.bytes==='number' && Number.isSafeInteger(manifest.bytes) && manifest.bytes>0 && file.isFile() && file.size===manifest.bytes;
  } catch {return false;}
}

type Resource={at:number;intervalMs:number;cpu:number;rssKiB:number;identity?:unknown};
export function overheadResources(rows:Resource[],from:number,to:number) {
  const core=rows.filter(r=>r.at>=from && r.at<to),seconds=(to-from)/1000;
  const covered=(list:Resource[])=>new Set(list.map(r=>Math.floor((r.at-from)/1000))).size>=seconds*.99;
  const cpu=core.filter(r=>Number.isFinite(r.cpu) && r.cpu>=0 && r.intervalMs>=800 && r.intervalMs<=1200);
  const rss=core.filter(r=>Number.isFinite(r.rssKiB) && r.rssKiB>0);
  const reasons:string[]=[];
  if(!covered(cpu)||!covered(rss))reasons.push('Resource coverage below 99% one-second samples');
  if(!rows.length || rows.some(r=>!r.identity || JSON.stringify(r.identity)!==JSON.stringify(rows[0]?.identity)))reasons.push('Container restart, changed start time or conditions');
  return {reasons,metrics:{'app.cpuMean':cpu.reduce((n,r)=>n+r.cpu,0)/cpu.length,'app.rssKiB':rss.length?Math.max(...rss.map(r=>r.rssKiB)):NaN}};
}
export async function reportOverheadArm(directory:string,exec:Executor,label='FORMAL') {
  const read=(name:string)=>JSON.parse(readFileSync(directory+'/'+name,'utf8'));
  try {
    const context=read('overhead-context.json'),{from,to}=context.window,load=scaledLoad(context.loadScale);
    if(context.formalRehearsal || context.label===rehearsalLabel)throw new Error('Rehearsal is never comparison evidence');
    if(context.pilot)throw new Error('Pilot is never comparison evidence');
    const ubuntu=context.label===ubuntuRelative;
    if((label===ubuntuRelative || ubuntu || context.ubuntuMachine!==undefined) && (!ubuntu || label!==context.label || context.target!=='local'))
      throw new Error('Mismatched Ubuntu arm label');
    if(context.target==='local' && ((!ubuntu && context.label!==macRelative)||JSON.stringify(context.load)!==JSON.stringify(load)))throw new Error('Missing/mismatched local load conditions');
    const reasons:string[]=[];
    if(!/^[a-f0-9]{40}$/.test(context.sha) || !/^[a-f0-9]{64}$/.test(context.patchSha256) || context.toolchains?.sha!==context.sha)reasons.push('Missing/mismatched source provenance');
    if(!Number.isFinite(context.epoch) || from!==context.epoch+600000 || to!==from+300000)throw new Error('Invalid shortened ramp/warm/core window');
    if(!context.generatorBefore || JSON.stringify(context.generatorBefore)!==JSON.stringify(context.generatorAfter))reasons.push('Changed generator host/toolchains');
    const ubuntuHost=(host:unknown)=>matchesUbuntuHost(host,context.ubuntuMachine);
    if(ubuntu && ![context.generator?.host,context.generatorBefore?.host,context.generatorAfter?.host].every(ubuntuHost))
      throw new Error('Missing/mismatched Ubuntu generator host');
    const configurations=context.generator?.configurations;
    if(!Array.isArray(configurations) || configurations.length!==11)throw new Error('Missing generator configuration');
    configurations.forEach((config:Record<string,string>,i:number)=>{
      const expected={DM_FORMAL:'1',DM_FORMAL_SCENARIO:'main',DM_EPOCH:String(context.epoch),DM_SECONDS:'605',DM_SEND_START:'300',DM_CONNECT_INTERVAL_MS:'30000',DM_SOCKETS:String(load.socketsPerOrganization),DM_SENDERS:String(load.sendersPerOrganization),DM_RATE:i===10?'0':String(load.sendsPerOrganization),DM_OPEN_RATE:i===10?'0':String(load.opensPerOrganization),DM_BROWSE_RATE:i===10?String(load.browsing):'0',DM_BROWSER_ONLY:i===10?'1':'0',DM_LEDGER:'1',DM_SMOKE:'0'};
      if(ubuntu && (config.DM_FORMAL_LABEL!==label || config.BASE_URL!=='https://'+ubuntuGeneratorAddress))reasons.push('Mismatched Ubuntu generator route or label');
      if(context.target==='local' && config.DM_LOAD_SCALE!==load.factor)reasons.push('Mismatched generator scale');
      if(Object.entries(expected).some(([key,value])=>config[key]!==value))reasons.push('Mismatched generator configuration');
    });
    const localEnv=context.target==='local'?['DM_FORMAL_TARGET=local',...(ubuntu?['DM_FORMAL_LABEL='+ubuntuRelative]:[])]:[];
    const generatorLimits:unknown[]=[];
    const generatorPlacement:unknown[]=[];
    const workload: NonNullable<OverheadArm['workload']> = [];
    const summaries=[];
    for(let shard=0;shard<11;shard++) {
      for(const file of ['metrics.json','run.log','summary.json'])if(!existsSync(`${directory}/shard-${shard}/${file}`))throw new Error('Missing generator log');
      if(!retainedLog(`${directory}/shard-${shard}/run.log`,read(`shard-${shard}/run.log-retention.json`)))throw new Error('Missing/incomplete generator logs');
      const dir=directory+'/overhead-'+shard;mkdirSync(dir,{mode:0o700});symlinkSync(`${directory}/shard-${shard}`,dir+'/shard-0','dir');
      await checked(exec,{program:'env',args:[...localEnv,'DM_FORMAL_MODE=formal','DM_FORMAL_SCENARIO=main','DM_SHARDS=1',`DM_SOCKETS=${shard===10?10000:load.socketsPerOrganization}`,`DM_WINDOW_FROM=${from}`,`DM_WINDOW_TO=${to}`,process.execPath,resolve(import.meta.dirname,'dms-summary.ts'),dir],timeout:600000});
      const combined=JSON.parse(readFileSync(dir+'/combined.json','utf8'));
      summaries.push(combined);
      const container=read(`shard-${shard}/container.json`);
      if(ubuntu) {
        if(!container.id || !existsSync(`${directory}/shard-${shard}/placement.json`))
          throw new PlacementError('Missing Ubuntu generator placement evidence');
        generatorPlacement.push(placementConditions(read(`shard-${shard}/placement.json`),'client',container.id));
      }
      if(!container.limits)reasons.push('Missing generator resource limits');
      generatorLimits.push(container.limits);
      if(container.restarts!==0 || !Number.isFinite(container.startedAt) || container.startedAt>context.epoch || container.startedAt<container.createdAt || container.startedAt-container.createdAt>5000 || container.exit!==0 || container.image!==context.generatorBefore.k6)reasons.push('Generator container restart/start-time/image mismatch');
      const summary=read(`shard-${shard}/summary.json`),metrics=summary.metrics;
      if(ubuntu && summary.label!==label)reasons.push('Mismatched Ubuntu generator summary label');
      const errors=metrics?.dm_errors?.values?.count;
      let dropped=metrics?.dropped_iterations?.values?.count;
      if(dropped===undefined && summary.state?.testRunDurationMs>=900000 && metrics?.iterations?.values?.count>0)dropped=0;
      if(errors!==0)reasons.push('Missing/nonzero dm_errors');
      if(dropped!==0)reasons.push('Missing/nonzero dropped_iterations');
      const offered: Record<string, number> = {};
      const buckets=combined.offeredWork?.buckets;
      if(Array.isArray(buckets))for(const bucket of buckets as OfferedBucket[]) {
        for(const [kind,count] of Object.entries(bucket?.offered ?? {}))offered[kind]=(offered[kind] ?? 0)+count;
      }
      workload.push({shard,peakConnections:combined.peakConnections,offered,errors,dropped});
    }
    const exits=read('exits.json');
    if(exits.length!==11 || new Set(exits.map((r:{shard:number})=>r.shard)).size!==11 || Array.from({length:11},(_,i)=>i).some(i=>!exits.some((r:{shard:number;code:number})=>r.shard===i && r.code===0)))reasons.push('Missing/failed generator');
    reasons.push(...concurrentBrowsingReasons({from,to},summaries.slice(0,10),summaries[10],'main',load));
    const dbLog=read('db-log-retention.json');
    if(!retainedLog(directory+'/db.log',dbLog) || !Number.isFinite(dbLog.startedAt) || !Number.isFinite(dbLog.endedAt) || dbLog.startedAt>from || dbLog.endedAt<to)reasons.push('Missing/incomplete DB logs');
    const appLog=read('app-log-retention.json');
    if(!retainedLog(directory+'/app.log',appLog) || !Number.isFinite(appLog.startedAt) || !Number.isFinite(appLog.endedAt) || appLog.startedAt>from || appLog.endedAt<to)reasons.push('Missing/incomplete app logs');
    let pool: OverheadArm['pool'];
    if(context.arm==='C' && retainedLog(directory+'/app.log',appLog)) {
      pool=productionPoolEvidence(readFileSync(directory+'/app.log','utf8').split('\n'),from,to,readExpectedPoolLayout(directory),appLog);
      reasons.push(...pool.reasons);
    }
    const resource=(role:string)=>readFileSync(directory+'/resources-'+role+'.jsonl','utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
    const appResources=overheadResources(resource('app'),from,to),dbResources=overheadResources(resource('db'),from,to);
    reasons.push(...appResources.reasons,...dbResources.reasons);
    const appObservation=read('overhead-observation-app.json'),dbObservation=read('overhead-observation-db.json');
    for(const observation of [appObservation,dbObservation]) {
      if(ubuntu && ![observation.before?.host,observation.after?.host].every(ubuntuHost))reasons.push('Missing/mismatched Ubuntu service host');
      if(!observation.before?.host || !observation.before?.toolchains || observation.before?.toolchains?.source?.sha!==context.sha || !(observation.before?.limits?.cpu>0) || !(observation.before?.limits?.memory>0))reasons.push('Missing host/resource/toolchain evidence');
    }
    for(const observation of [appObservation,dbObservation])if(JSON.stringify(observation.before)!==JSON.stringify(observation.after))reasons.push('Changed host, toolchain or container conditions');
    const fixture=read('overhead-restore.json');
    let placement;
    if(ubuntu) {
      const app=servicePlacementConditions(appObservation.before,'app');
      const db=servicePlacementConditions(dbObservation.before,'db');
      servicePlacementConditions(appObservation.after,'app');
      servicePlacementConditions(dbObservation.after,'db');
      placement={app:app.service,db:db.service,caddy:app.caddy,generators:generatorPlacement,
        restore:{space:placementConditions(fixture.placement?.space,'server'),copy:placementConditions(fixture.placement?.copy,'server')}};
    }
    if(!fixture.snapshot || fixture.snapshot!==fixture.expectedSnapshot)reasons.push('Missing/mismatched fixture snapshot');
    const metrics:Record<string,number>={...appResources.metrics},samples:Record<string,number>={};
    // Keep each request class and its population; no mixing with separate browsing Organization.
    const aggregate=directory+'/overhead-aggregate';mkdirSync(aggregate,{mode:0o700});
    for(let i=0;i<10;i++)symlinkSync(`${directory}/shard-${i}`,aggregate+'/shard-'+i,'dir');
    await checked(exec,{program:'env',args:[...localEnv,'DM_FORMAL_MODE=formal','DM_FORMAL_SCENARIO=main','DM_SHARDS=10',`DM_WINDOW_FROM=${from}`,`DM_WINDOW_TO=${to}`,process.execPath,resolve(import.meta.dirname,'dms-summary.ts'),aggregate],timeout:600000});
    const aggregateLatencies=JSON.parse(readFileSync(aggregate+'/combined.json','utf8')).latencies;
    for(const [shape,[,key]] of Object.entries(overheadClasses)) {
      const populations=(shape==='first'||shape==='deep'?[summaries[10]]:summaries.slice(0,10)).map(s=>s.latencies[key]);
      samples[shape]=populations.reduce((n,p)=>n+(p?.samples ?? 0),0);
      // Aggregate raw samples are reduced together, rather than averaging percentiles.
      const latency=(shape==='first'||shape==='deep'?summaries[10].latencies:aggregateLatencies)[key];
      for(const p of ['p95','p99'])metrics[shape+'.'+p]=latency?.[p];
      if(populations.some(p=>!p || p.samples<=0))reasons.push('Missing request class population '+shape);
    }
    const conditions={loadScale:load.factor,target:context.target ?? 'ssh',label:context.label ?? 'FORMAL',sha:context.sha,patchSha256:context.patchSha256,hosts:[appObservation.before.host,dbObservation.before.host,context.generator.host],limits:[appObservation.before.limits,dbObservation.before.limits,generatorLimits],snapshot:fixture.snapshot,generator:{...context.generator,configurations:configurations.map(({DM_EPOCH,...rest}:Record<string,string>)=>rest)},toolchains:[appObservation.before.toolchains,dbObservation.before.toolchains,context.toolchains],...(placement?{placement}:{})};
    for(const obs of [appObservation,dbObservation])if(obs.before.sha!==context.sha)reasons.push('Source SHA mismatch');
    if(appObservation.before.revision!==(context.expectedRevision ?? context.sha))reasons.push('Image SHA mismatch');
    if(appObservation.before.image!==context.expectedImage)reasons.push('Image digest mismatch');
    const report:OverheadArm={label:context.label ?? 'FORMAL',acceptance:false,load,arm:context.arm,metrics,samples,conditions,imageDigest:appObservation.before.image,reasons,workload,...(pool?{pool}:{})};
    writeFileSync(directory+'/judgment.json',JSON.stringify(report,null,2),{mode:0o600});return report;
  } catch(error) {
    const report:OverheadArm={label,acceptance:false,arm:'B',metrics:{},samples:{},conditions:{},imageDigest:'',reasons:[error instanceof Error?error.message:'Missing overhead evidence'],
      ...(error instanceof PlacementError?{infrastructureFailure:true}:{})};
    writeFileSync(directory+'/judgment.json',JSON.stringify(report),{mode:0o600});return report;
  }
}
