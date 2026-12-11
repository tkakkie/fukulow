// Coordinates the run lifecycle so preflight, measured attempts and cleanup share one owner.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, chmodSync, renameSync, readdirSync, lstatSync, realpathSync, rmdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { isIP } from 'node:net';
import { readRunConfig, requireSeedDiagnostic, quote, type Config } from './dms-formal-config.ts';
import { execute, checked, transferImage, CommandFailure, type Executor } from './dms-formal-exec.ts';
import { requireHeadroom, requireStartHeadroom, HeadroomError, GiB, summaryLimit, type StartSpaceProbe } from './dms-formal-storage.ts';
import { poolOverheadDesign, judgeOverhead, overheadOrder, type OverheadArm } from './dms-formal-overhead.ts';
import { ImageSetupError, verifyLocalImages, type LocalImages } from './dms-formal-images.ts';
import { busyShare, clientCpuBusyPercent, sampleClientCpu } from './dms-formal-client-cpu.ts';
import { markRehearsal, markRehearsalOutput, rehearsalReceipt, writeRehearsalReceipt } from './dms-formal-rehearsal-artifacts.ts';
import { rehearsalLabel, rehearsalMark, rehearsalVerdict, requireFormalRehearsal } from './dms-formal-rehearsal.ts';
import { shortSchedule, shortTiming } from './dms-formal-timing.ts';
import { prepareImages } from './dms-formal-prepare.ts';
import { BaselinePatchError, reviewedPoolPatch } from './dms-formal-source.ts';
import { isMixedScenario, scenarioAcceptance } from './dms-formal-scenarios.ts';
import { scaledLoad, localLimits, localCopy } from './dms-formal-local.ts';
import { deferredScenarios, judge } from './dms-formal-judgment.ts';
import { renderJudgment } from './dms-formal-judgment-markdown.ts';
import { failureDetails, writeDiagnostic } from './dms-formal-diagnostics.ts';
import { redactSeedDbLogs, seedFailure, seedRehearsal, type SeedStop } from './dms-formal-seed-diagnostic.ts';
import { batchSummaryFailures, seedBatchSummary, seedShape } from './dms-formal-seed-samplers.ts';
import { dockerVmLogDirectory, redactHostText } from './dms-formal-host-records.ts';
import { localPlatform, localRunParent, macRelative, ubuntuMachine, ubuntuRelative } from './dms-formal-platform.ts';
import { ubuntuAppAddress } from './dms-formal-network.ts';
import { claimUbuntuHost } from './dms-formal-ubuntu.ts';
import { placementConditions, UbuntuPreflightError } from './dms-formal-placement.ts';
import { PlacementError } from './slice5/ubuntu-placement.ts';
import { instrumentFormalSeed, seedInstrumentation, type FormalSeedInstrumentation } from './dms-formal-seed-instrumentation.ts';
export const sshOptions=['-o','BatchMode=yes','-o','ConnectTimeout=10','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=2','-o','StrictHostKeyChecking=yes'];
export type Runtime = { exec:Executor; transfer:typeof transferImage; on:(signal:'SIGINT'|'SIGTERM',listener:()=>void)=>void; off:(signal:'SIGINT'|'SIGTERM',listener:()=>void)=>void; vmLogDirectory?:string; startSpace?:StartSpaceProbe; readUbuntuMachine?:typeof ubuntuMachine; sampleClientCpu?:typeof sampleClientCpu };
const defaultRuntime:Runtime={exec:execute,transfer:transferImage,on:(s,f)=>process.on(s,f),off:(s,f)=>process.off(s,f)};
export const cleanupReserveMs=10*60*1000;
export const localCleanupMs=190_000;
// The DB log save before cleanup fits the reserve's slack over the three sequential 190 s local cleanups (checked by a test).
export const dbLogTimeoutMs=10_000;
// Seed diagnostic collection after an interrupt or the deadline: the sampler stop, the host sampler stop and the DB
// log all end within collectionSlackMs of it, so the three local cleanups keep their allowances (checked by a test).
export const collectionSlackMs=cleanupReserveMs-3*localCleanupMs;
// Wall-clock end of the collection: the cleanup allowances before the deadline, and the slack after an interrupt.
export const collectionEndMs=(deadline:number|undefined,interruptedAtMs:number|undefined)=>
  Math.min(deadline===undefined?Infinity:deadline-3*localCleanupMs,interruptedAtMs===undefined?Infinity:interruptedAtMs+collectionSlackMs);
// The DB log of a run, with exit 3 only when Docker reports no such container; any other inspect failure (the daemon
// refused or did not answer) exits 4, so it is recorded as failed, never as missing.
export const dbLogCommand=(container:string)=>`sh -c 'out=$(docker container inspect "$1" 2>&1 >/dev/null) || { case "$out" in *"No such container"*|*"No such object"*) exit 3;; esac; exit 4; }; exec docker logs --timestamps "$1" 2>&1' db-log ${quote(container)}`;
export const attemptBudgetMs=(mode:'formal'|'smoke')=>mode==='formal'?150*60*1000:30*60*1000;
export const canStartAttempt=(config:Config,now=Date.now())=>config.deadline===undefined || config.deadline-now>=(config.pilot||config.formalRehearsal?shortSchedule(0,config.pilotSeconds ?? 60).until-shortTiming.lead*1000+120_000:attemptBudgetMs(config.mode))+cleanupReserveMs;

export function planRun(config: Config, platform?: NodeJS.Platform) {
  const overhead=config.scenario==='pool-overhead', local=config.target==='local', pilot=config.pilot===true;
  if(local && (config.scenario==='main'||config.scenario==='held200'||(!overhead && config.mode!=='smoke')))throw new Error('Local main/held200 acceptance scenarios are refused');
  const localOs=local?localPlatform(platform):undefined, ubuntu=localOs==='linux';
  if(pilot && (!local||!overhead))throw new Error('Pilot requires local pool-overhead');
  const formalRehearsal=config.formalRehearsal===true;
  if(formalRehearsal) {
    requireFormalRehearsal(config);
    if(!ubuntu)throw new Error('Formal rehearsal requires Ubuntu client CPU counters and placement');
  }
  const diagnostic=config.seedDiagnostic===true, baseline=diagnostic && config.seedBaseline===true;
  // A seed diagnostic rehearsal (#920) is the same arm at small size, marked in every record and never pair evidence.
  if(config.seedRehearsal && !diagnostic)throw new Error('Rehearsal requires a seed diagnostic arm');
  const rehearsal=config.seedRehearsal===true, marked=rehearsal?{rehearsal:true}:{};
  const load=scaledLoad(config.loadScale ?? (diagnostic ? '1/25' : undefined)),label=formalRehearsal?rehearsalLabel:diagnostic?(ubuntu?ubuntuRelative+' ':'')+(rehearsal?'DIAGNOSTIC REHEARSAL':'DIAGNOSTIC'):local?(ubuntu?ubuntuRelative:macRelative):config.mode==='smoke'?'NON-ACCEPTANCE':'FORMAL';
  if(diagnostic)requireSeedDiagnostic(config,load.factor);
  if(!overhead && load.factor!=='1/1')throw new Error('Scale requires pool-overhead');
  if(overhead && !formalRehearsal && (config.mode!=='formal' || config.attempts!==3 || !config.reviewedPatchSha256))throw new Error('Pool overhead requires formal mode, three pairs and the reviewed patch SHA256');
  const patchSha256=overhead?reviewedPoolPatch(config,resolve(import.meta.dirname,'..')).sha256:undefined;
  const design=formalRehearsal?{label,procedure:'One B/C pair with the pilot fixture and timing, restoring the snapshot before each arm.'}:{...poolOverheadDesign,label,procedure:ubuntu?'UBUNTU-RELATIVE: three pairs B/C, C/B, B/C; identical restored main fixture, scale and recorded resources; 300 s ramp, 300 s warm-up, 300 s judged core; all three roles share one Ubuntu host and its native Docker Engine. Raw logs retained.':local?'MAC-RELATIVE: three pairs B/C, C/B, B/C; identical restored main fixture, scale and recorded resources; 300 s ramp, 300 s warm-up, 300 s judged core; all three roles share the developer Mac and Docker Desktop VM. Raw logs retained.':poolOverheadDesign.procedure};
  const totalArms=diagnostic?0:pilot?1:formalRehearsal?2:overhead?6:config.attempts;
  const instrumentSeed=overhead && config.mode==='formal' && !diagnostic;
  return { overhead, local, localOs, ubuntu, pilot, formalRehearsal, diagnostic, baseline, rehearsal, marked, load, label, patchSha256, design, totalArms, instrumentSeed };
}

type RunPlan = ReturnType<typeof planRun>;

async function anonymousVolumes(exec:Executor, timeout=5000) {
  const names=await checked(exec,{program:'docker',args:['volume','ls','-q','--filter','label=com.docker.volume.anonymous'],timeout});
  return names.split(/\s+/).filter(Boolean);
}

function createRunControl(config: Config, runtime: Runtime, plan: RunPlan, id: string, machine?: string, volumesBefore?: Set<string>) {
  const { local, diagnostic, marked, label, totalArms } = plan;
  const root=`${plan.localOs?realpathSync(localRunParent(plan.localOs,config.output)):'/tmp'}/${id}`, checkout=resolve(import.meta.dirname,'..');
  const roleRoot=(host:string)=>local?root+'/'+host:root;
  const json=(name:string,value:unknown)=>{const path=`${config.output}/${name}`,temp=path+'.tmp';writeFileSync(temp,JSON.stringify(plan.formalRehearsal?markRehearsal(Array.isArray(value)?value:{scenario:config.scenario,...value as object}):Array.isArray(value)?value:{scenario:config.scenario,...value as object,label},null,2),{mode:0o600});renameSync(temp,path);};
  const progress = {
    phase: 'initializing',
    operation: 'initializing',
    outcome: 'running',
    attempt: 0,
    lastError: null as string | null,
    interrupted: false,
    interruptedAtMs: undefined as number | undefined,
    seedStop: undefined as SeedStop | undefined,
    seedInstrumentation: undefined as FormalSeedInstrumentation | undefined,
    infrastructureFailure: false,
    statusWriteFailed: false,
    hostSetupStarted: false,
  };
  const start=new Date().toISOString();
  const status = () => {
    try {
      json('status.json',{
        id,label,phase:progress.phase,operation:progress.operation,outcome:progress.outcome,
        attempt:Math.min(progress.attempt,totalArms),started:start,updated:new Date().toISOString(),lastError:progress.lastError,
        ...(diagnostic?{status:'NOT EVALUATED',seedStop:progress.seedStop,...marked}:{}),
      });
    } catch {
      progress.statusWriteFailed=true;
      console.error('Status write failed; cleanup remains active');
    }
  };
  const abort = new AbortController();
  const bounded=(timeout:number)=>progress.phase==='cleanup'||config.deadline===undefined?timeout:Math.max(1000,Math.min(timeout,config.deadline-Date.now()-cleanupReserveMs));
  const hosts=[config.app,config.db,config.generator];
  const remote=(host:string,command:string,timeout=120000,log?:string)=>checked(runtime.exec,{program:local?'sh':'ssh',args:local?['-c',command.replaceAll(quote(root).slice(1,-1),()=>quote(roleRoot(host)).slice(1,-1))]:[...sshOptions,host,command],timeout:bounded(timeout),log,signal:progress.phase==='cleanup' ? undefined : abort.signal});
  const invocation=(op:string,n:number,epoch:number)=>`env NODE_EXTRA_CA_CERTS=${quote(root+'/ca.crt')} ${local?quote(process.execPath):'node'} ${quote(root+'/harness/load/dms-formal-host.ts')} ${quote(op)} ${n} ${epoch}`;
  const worker=async(host:string,op:string,n=progress.attempt,epoch=0,timeout=120000)=>{
    progress.operation=op;status();
    const limit=bounded(timeout),path=`${config.output}/host-${hosts.indexOf(host)}-${op}-${n}`;
    try {
      return await remote(host,local?invocation(op,n,epoch):`timeout --signal=KILL ${Math.max(1,Math.ceil(limit/1000)-5)}s sh -c 'export DM_FORMAL_OWNED_GROUP=$PPID; exec "$@"' dm-worker ${invocation(op,n,epoch)}`,limit,path+'.log');
    } catch(error) {
      // A killed or unreachable worker cannot write its own failure record.
      writeDiagnostic(line=>writeFileSync(path+'-invocation-failure.json',line,{mode:0o600}),
        {event:'worker-invocation-failure',step:op,attempt:n,...failureDetails(error)});
      if(plan.ubuntu) {
        // Only the worker's fixed diagnostic record can supply a public reason.
        try {
          const line=readFileSync(path+'.log','utf8').trimEnd().split('\n').at(-1) ?? '';
          const record=JSON.parse(line);
          if(record.event==='worker-failure' && record.step===op && typeof record.message==='string') {
            if(record.errorClass==='PlacementError')error=new PlacementError(record.message);
            if(record.errorClass==='UbuntuPreflightError')error=new UbuntuPreflightError(record.message);
          }
        } catch { /* The worker may have been killed before it could write. */ }
      }
      throw error;
    }
  };
  // Every run keeps the redacted DB log before cleanup removes the container, bounded by dbLogTimeoutMs (also on the
  // remote host) so container removal keeps its allowances; a failed or timed-out save is recorded and changes no result.
  const saveRunDbLog=async()=>{
    try {
      const logs=dbLogCommand(id+'-db-1');
      const raw=await remote(config.db,local?logs:`timeout --signal=KILL ${dbLogTimeoutMs/1000-2}s ${logs}`,dbLogTimeoutMs);
      writeFileSync(`${config.output}/db.log`,redactSeedDbLogs(raw)+'\n',{mode:0o600});
    } catch(error) {
      const code=error instanceof CommandFailure?error.exitCode:undefined;
      try {json('db-log-collection.json',{collection:'db.log',status:code===3?'missing':'failed',
        reason:code===3?'The DB container did not exist':code===4?'docker container inspect failed for another reason than a missing container':'docker logs failed or timed out with the DB container present'});} catch {/* Output directory unavailable. */}
    }
  };
  let cleanupPromise:Promise<void>|undefined;
  const cleanup=()=>cleanupPromise ??= (async()=>{
    if(plan.ubuntu && !progress.hostSetupStarted)return;
    progress.phase='cleanup';status();
    if(!diagnostic)await saveRunDbLog();
    // Local roles share one daemon: cleanup is sequential to avoid racing the
    // same run-owned containers, networks and volumes.
    const localCleanup=async()=>{
      const rows:PromiseSettledResult<string>[]=[];
      for(const host of hosts) {
        try {
          const value=await remote(host,`if test -f ${quote(root+'/state.json')}; then ${invocation('cleanup',0,0)} && ${invocation('stop-workers',0,0)}; fi`,190000,`${config.output}/host-${hosts.indexOf(host)}-cleanup.log`);
          rows.push({status:'fulfilled',value});
        } catch(reason) {rows.push({status:'rejected',reason});}
      }
      return rows;
    };
    const failures=local?await localCleanup():await Promise.allSettled(hosts.map(host=>remote(host,`if test -f ${quote(root+'/harness/load/dms-formal-host.ts')} && test -f ${quote(root+'/state.json')}; then timeout --signal=KILL 180s sh -c 'export DM_FORMAL_OWNED_GROUP=$PPID; exec "$@"' dm-worker env NODE_EXTRA_CA_CERTS=${quote(root+'/ca.crt')} node ${quote(root+'/harness/load/dms-formal-host.ts')} cleanup && timeout --signal=KILL 10s sh -c 'export DM_FORMAL_OWNED_GROUP=$PPID; exec "$@"' dm-worker env NODE_EXTRA_CA_CERTS=${quote(root+'/ca.crt')} node ${quote(root+'/harness/load/dms-formal-host.ts')} stop-workers; else rm -rf ${quote(root)}; fi`,190000,`${config.output}/host-${hosts.indexOf(host)}-cleanup.log`)));
    json('cleanup.json',failures.map((result,index)=>({role:['app','db','generator'][index],ok:result.status==='fulfilled',retained:result.status==='fulfilled'?'Private scratch/raw evidence and shared base images/cache (if bootstrapped)':'Removal failed; inspect host cleanup log'})));
    if(volumesBefore) {
      const end=Math.min(config.deadline ?? Infinity,(progress.interruptedAtMs ?? Infinity)+cleanupReserveMs);
      const timeout=Math.min(5000,end-Date.now());
      const after=timeout>0?await anonymousVolumes(runtime.exec,timeout).catch(()=>undefined):undefined;
      const remaining=after?.filter(name=>!volumesBefore.has(name));
      json('cleanup-volumes.json',remaining?{ok:remaining.length===0,remaining}:{ok:false,reason:'Anonymous volume inventory unavailable'});
      if(!remaining || remaining.length) {
        const error=new Error('Docker volume cleanup incomplete; see cleanup-volumes.json');
        progress.lastError ??= error.message;
        throw error;
      }
    }
    if (failures.some(result=>result.status==='rejected')) throw new Error('Remote cleanup incomplete; see cleanup.json and private state');
  })();
  const signal=()=>{progress.interrupted=true;progress.interruptedAtMs ??= Date.now();abort.abort();progress.lastError='Interrupted by signal';status();if(progress.phase!=='seed' || !(diagnostic || plan.instrumentSeed))void cleanup().catch(()=>{});};
  // Registered before the first remote directory, image, container or volume exists.
  runtime.on('SIGINT',signal);runtime.on('SIGTERM',signal);
  const heartbeat=setInterval(status,15000);
  const deadlineTimer=config.deadline===undefined?undefined:setTimeout(()=>{progress.lastError='Configured deadline cleanup reserve reached';signal();},Math.max(0,config.deadline-Date.now()-cleanupReserveMs));
  const checkpoint=()=>{if(progress.interrupted)throw new Error('Interrupted');};
  const change=(next:string)=>{checkpoint();progress.phase=next;status();console.log(`${label} ${config.scenario}: ${progress.phase}${progress.attempt ? ` (attempt ${progress.attempt})` : ''}`);};
  // cp and scp can print home paths and run paths; transfer.log keeps only the redacted text.
  let runSecrets:string[]=[];
  const transferRedact=(text:string)=>redactHostText(text,{secrets:runSecrets});
  const artifact=async(host:string,path:string,destination:string,raw=false)=>{
    progress.operation='transfer:'+path;status();
    if(!raw) { const size=local?Number(await checked(runtime.exec,{program:process.execPath,args:[resolve(import.meta.dirname,'dms-formal-local.ts'),'size',roleRoot(host)+'/'+path],timeout:bounded(10000),signal:abort.signal})):Number(await remote(host,`du -sb ${quote(root+'/'+path)} | cut -f1`,10000));if(!Number.isFinite(size)||size>summaryLimit)throw new Error('Artifact exceeds bounded 32 MiB transfer'); }
    if(local) {await localCopy(runtime.exec,roleRoot(host)+'/'+path,destination,bounded(raw?3600000:120000),abort.signal,`${config.output}/transfer.log`,transferRedact);return;}
    // scp is bounded, uses SSH config aliases, and never interpolates credentials.
    await checked(runtime.exec,{program:'scp',args:[...sshOptions,'-r',`${host}:${root}/${path}`,destination],timeout:bounded(raw?3600000:120000),signal:abort.signal,log:`${config.output}/transfer.log`,redactLog:transferRedact});
  };
  const upload=async(host:string,source:string,dest:string)=>{if(local){await localCopy(runtime.exec,source,roleRoot(host)+'/'+dest,bounded(600000),abort.signal,`${config.output}/transfer.log`,transferRedact);return;}return checked(runtime.exec,{program:'scp',args:[...sshOptions,source,`${host}:${root}/${dest}`],timeout:600000,signal:abort.signal,log:`${config.output}/transfer.log`,redactLog:transferRedact});};
  const setRunSecrets = (secrets: string[]) => { runSecrets = secrets; };
  const finish = async () => {
    try {
      if(progress.outcome!=='setup-failure')await cleanup();
    } catch (error) {
      if(!plan.ubuntu || !progress.lastError)progress.lastError='Remote cleanup incomplete';
      throw error;
    } finally {
      clearInterval(heartbeat);
      clearTimeout(deadlineTimer);
      runtime.off('SIGINT',signal);
      runtime.off('SIGTERM',signal);
      progress.phase=progress.lastError?'failed':'complete';
      if(progress.outcome!=='setup-failure')progress.outcome=progress.lastError?'infrastructure-failed':'complete';
      status();
    }
  };
  return { config, runtime, plan, id, machine, root, checkout, roleRoot, json, progress, status, abort,
    bounded, hosts, remote, worker, checkpoint, change, artifact, upload, setRunSecrets, finish };
}

type RunControl = ReturnType<typeof createRunControl>;

export function imageArms(images: LocalImages, plan: Pick<RunPlan,'diagnostic'|'baseline'|'pilot'|'totalArms'>) {
  if(plan.diagnostic)return [{arm:plan.baseline?'baseline':'instrumented',...images.candidate}];
  return Array.from({length:plan.totalArms},(_,index)=>{
    const arm=images.baseline?overheadOrder[index]:plan.pilot?'C':'app';
    return {attempt:index+1,arm,...(arm==='B'?images.baseline:images.candidate)};
  });
}

async function preflight(control: RunControl) {
  const { config, runtime, id, machine, root, checkout, roleRoot, json, hosts, change, checkpoint,
    remote, upload, worker, artifact, setRunSecrets, abort, bounded } = control;
  const { diagnostic, overhead, baseline, rehearsal, formalRehearsal, marked, design, label, load, local, pilot, patchSha256, totalArms } = control.plan;
  mkdirSync(config.output,{mode:0o700});
  if(formalRehearsal)writeRehearsalReceipt(config.output);
  if(diagnostic)json('summary.json',{status:'NOT EVALUATED',acceptance:false,attempts:[],...marked});
  else if(overhead)json('summary.json',{scenario:'pool-overhead',status:'NOT EVALUATED',acceptance:false,design,...(formalRehearsal?rehearsalVerdict:{})});
  requireHeadroom(config.output,2*GiB);
  const metadata={id,mode:config.mode,label,load,pilot,limits:local?(config.limits ?? localLimits):undefined,sha:config.sha,acceptance:false,...marked};
  json('metadata.json',metadata);
  let localImages: LocalImages | undefined;
  if(local) {
    change('verify-images');
    localImages=await verifyLocalImages(runtime.exec,config,abort.signal,bounded(120_000),machine);
    json('metadata.json',{...metadata,imageArms:imageArms(localImages,control.plan)});
  }
  change('preflight');
  const address=async(host:string)=>{
    const text=await checked(runtime.exec,{program:'ssh',args:['-G',host],timeout:10000});
    const value=/^hostname (\S+)$/m.exec(text)?.[1];
    if(!value || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(value))throw new Error('SSH HostName must be a routable IPv4 address or DNS name');return value;
  };
  const [appAddress,dbAddress]=local?[machine?ubuntuAppAddress:'localhost','db']:await Promise.all([address(config.app),address(config.db)]);
  if(!local && isIP(appAddress))throw new Error('Remote app SSH HostName must be a DNS hostname: HTTPS clients omit TLS SNI for IP addresses, which Caddy strict_sni_host rejects');
  const pin=(file:string,pattern:RegExp)=>{const value=pattern.exec(readFileSync(`${checkout}/${file}`,'utf8'))?.[1];if(!value)throw new Error('Missing repository image pin');return value;};
  const common={...(formalRehearsal?{formalRehearsal:true}:{}),...(machine?{ubuntuMachine:machine}:{}),...(diagnostic?{seedDiagnostic:true}:{}),...(baseline?{seedBaseline:true}:{}),...(rehearsal?{seedRehearsal:true}:{}),...(control.plan.instrumentSeed?{seedInstrumentation:true}:{}),id,overhead,pilot,localImages,pilotSeconds:config.pilotSeconds ?? 60,target:config.target ?? 'ssh',loadScale:load.factor,load,limits:local?(config.limits ?? localLimits):undefined,sourceCheckout:checkout,localRoot:root,label,patchSha256,scenario:overhead||config.scenario==='smoke'?'main':config.scenario,sha:config.sha,mode:config.mode,appAddress,dbAddress,generatorTarget:config.generator,attempts:totalArms,dbPassword:randomBytes(32).toString('hex'),appPassword:randomBytes(32).toString('hex'),setupToken:randomBytes(32).toString('hex'),postgres:pin('load/compose.yml',/image: (postgres:\S+)/),k6:pin('Makefile',/K6_IMAGE := (\S+)/),caddy:pin('compose.yml',/image: (caddy:\S+)/),nodeVersion:readFileSync(`${checkout}/.node-version`,'utf8').trim()};
  setRunSecrets([common.dbPassword,common.appPassword,common.setupToken]);
  if(!diagnostic)json('private-state.json',{...common,hosts});
  await checked(runtime.exec,{program:'tar',args:['--exclude=node_modules','-czf',`${config.output}/harness.tgz`,'-C',checkout,'load','web/src','deploy/Caddyfile',...(formalRehearsal?['-C',config.output,rehearsalReceipt]:[])],timeout:120000});
  chmodSync(`${config.output}/harness.tgz`,0o600);
  for(const [index,host] of hosts.entries()) {
    checkpoint();
    // A failed invocation can leave host setup in flight.
    control.progress.hostSetupStarted=true;
    await remote(host,`umask 077; mkdir ${local?'-p ':''}${quote(root)}; mkdir ${quote(root+'/harness')}`);
    await upload(host,`${config.output}/harness.tgz`,'harness.tgz');
    const hostState={...common,role:['app','db','generator'][index]};
    if(diagnostic)writeFileSync(roleRoot(host)+'/state.json',JSON.stringify(hostState),{mode:0o600});
    else {
      json('host-state.json',hostState);
      await upload(host,`${config.output}/host-state.json`,'state.json');
    }
    await remote(host,`tar -xzf ${quote(root+'/harness.tgz')} -C ${quote(root+'/harness')}`);
    await worker(host,'preflight');
    await artifact(host,'preflight.json',`${config.output}/preflight-${index}.json`);
  }
  const identities=hosts.map((_,i)=>JSON.parse(readFileSync(`${config.output}/preflight-${i}.json`,'utf8')).machine);
  if(machine && identities.some(identity=>identity!==machine))throw new Error('Local Ubuntu worker host mismatch');
  if(!local && new Set(identities).size!==3)throw new Error('Hosts are not three separate machines');
  if(!local){await worker(config.app,'rtt');await worker(config.generator,'rtt');}
  return { common, identities };
}

async function startServices(control: RunControl, localImages: LocalImages | undefined): Promise<string> {
  const { config, runtime, id, roleRoot, abort, change, checkpoint, worker, artifact, upload } = control;
  const { local, overhead, diagnostic, pilot } = control.plan;
  const imageSetup=local?'stage-local-images':'build';
  change(imageSetup);
  await worker(config.app,imageSetup,0,0,overhead?15000000:7500000);
  for(const host of local?[]:[config.db,config.generator]) {
    checkpoint();await runtime.transfer([...sshOptions,config.app,`timeout --signal=KILL 600s docker save ${quote(id+':release')}`],[...sshOptions,host,'timeout --signal=KILL 600s docker load'],600000,abort.signal);
  }
  change('services');
  await worker(config.generator,'prepare-generator',0,0,720000);
  await worker(config.db,'database',0,0,900000);
  await worker(config.app,'app',0,0,300000);
  if(control.plan.ubuntu) {
    for(const [role,host] of [['app',config.app],['caddy',config.app],['db',config.db],['migrate',config.db]] as const) {
      const file='placement-'+role+'.json';
      await artifact(host,file,`${config.output}/${file}`);
    }
  }
  if(overhead && !diagnostic) {
    if(!pilot) {
      await artifact(config.app,'overhead-images.json',`${config.output}/overhead-images.json`);
      await upload(config.generator,`${config.output}/overhead-images.json`,'overhead-images.json');
    }
    await artifact(config.app,'source-toolchains.json',`${config.output}/source-toolchains.json`);
    await upload(config.generator,`${config.output}/source-toolchains.json`,'source-toolchains.json');
  }
  if(!diagnostic)await artifact(config.app,'image.json',`${config.output}/image.json`);
  const imageId=JSON.parse(readFileSync(diagnostic?roleRoot(config.app)+'/image.json':`${config.output}/image.json`,'utf8'))[0].Id;
  if(localImages && imageId!==localImages.candidate.imageId)throw new Error('Started app image ID mismatch');
  if(!diagnostic)await artifact(config.db,'image.json',`${config.output}/db-image.json`);
  if(JSON.parse(readFileSync(diagnostic?roleRoot(config.db)+'/image.json':`${config.output}/db-image.json`,'utf8'))[0].Id!==imageId)throw new Error('Transferred image digest mismatch');
  const ca=diagnostic?roleRoot(config.app)+'/ca.crt':`${config.output}/ca.crt`;
  if(!diagnostic)await artifact(config.app,'ca.crt',ca);
  for(const host of [config.db,config.generator])await upload(host,ca,'ca.crt');
  return imageId;
}

function seedCollectors(control: RunControl, secrets: string[]) {
  const { config, runtime, id, roleRoot, abort, progress, bounded, plan } = control;
  // Run container commands on the DB host. The controller retains raw streams in its private scratch.
  const exec: Executor = plan.local ? runtime.exec : command => runtime.exec({
    ...command, program:'ssh', args:[...sshOptions, config.db,
      ['timeout','--signal=KILL',String(Math.max(1,Math.ceil((command.timeout ?? 120_000)/1000)))+'s',command.program,...command.args].map(quote).join(' ')],
  });
  return seedInstrumentation({
    exec, container:id+'-db-1', directory:config.output+'/formal', rawDirectory:roleRoot(config.db)+'/sampler-raw', local:plan.local,
    vmLogDirectory:plan.localOs==='darwin' ? runtime.vmLogDirectory ?? dockerVmLogDirectory() : undefined,
    ...(plan.ubuntu ? {ubuntu:true} : {}),
    secrets, baseline:plan.baseline, signal:abort.signal, hostLogTimeout:()=>bounded(600_000),
    collectionEnd:()=>collectionEndMs(config.deadline,progress.interruptedAtMs),runDbLogTimeoutMs:plan.instrumentSeed?dbLogTimeoutMs:undefined,
  });
}

async function collectSeedDiagnostic(control: RunControl, preflightResult: Awaited<ReturnType<typeof preflight>>, imageId: string) {
  const { config, roleRoot, worker, checkpoint, json, progress, status } = control;
  const { baseline, rehearsal, marked, load } = control.plan;
  const { common, identities } = preflightResult;
  progress.operation='seed';
  const directory=`${config.output}/formal`, scratch=roleRoot(config.db)+'/formal';
  const arm=baseline?'baseline':'instrumented';
  // The run conditions, compared between the arms by dms-formal-seed-effect.ts (the machine as a digest, not its name).
  // The seed diagnostic is pool-overhead only, which seeds the main fixture.
  const placement=control.plan.ubuntu?Object.fromEntries(['app','caddy','db','migrate'].map(role=>[role,
    placementConditions(JSON.parse(readFileSync(`${config.output}/placement-${role}.json`,'utf8')),'server')])):undefined;
  const conditions={...(control.machine?{ubuntuMachine:control.machine,label:control.plan.label,placement}:{}),sha:config.sha,machine:createHash('sha256').update(String(identities[0])).digest('hex').slice(0,16),load:load.factor,limits:common.limits,scenario:common.scenario,mode:config.mode,
    postgres:common.postgres,imageDigest:imageId,shape:rehearsal?{...seedRehearsal}:seedShape('main'),
    harnessSha256:createHash('sha256').update(readFileSync(`${config.output}/harness.tgz`)).digest('hex')};
  const startedAtMs=Date.now();
  const collectors=seedCollectors(control,[common.dbPassword,common.appPassword,common.setupToken]);
  let seedError:unknown;
  try {
    collectors.start();
    await worker(config.db,'seed',0,0,90000000);
    checkpoint();
  } catch(error) {
    seedError=error;
    try {progress.seedStop=JSON.parse(readFileSync(scratch+'/seed-stop.json','utf8')) as SeedStop;}
    catch {progress.seedStop=seedFailure(startedAtMs,Date.now());}
    status();
  }
  const endedAtMs=Date.now();
  const timing:{batches:Omit<ReturnType<typeof seedBatchSummary>,'perBatch'>|null}={batches:null};
  const collection=await collectors.collect(startedAtMs,endedAtMs,(dbLog,collectionFailures)=>{
    try {
      copyFileSync(scratch+'/seed-timing.jsonl',directory+'/seed-timing.jsonl');
      const {perBatch,...summary}=seedBatchSummary(readFileSync(directory+'/seed-timing.jsonl','utf8'),dbLog,{shape:conditions.shape,stop:progress.seedStop,arm});timing.batches=summary;
      if(!baseline)writeFileSync(directory+'/seed-batch-server.jsonl',perBatch.map(row=>JSON.stringify(row)+'\n').join(''),{mode:0o600});
    } catch {collectionFailures.push('seed-timing.jsonl');}
    // Every expected timing row must be present, with clock rows and server times in the instrumented arm.
    if(timing.batches)collectionFailures.push(...batchSummaryFailures(timing.batches));
  });
  const {samplers,hostSamples,dbLogStream,collectionFailures}=collection;
  const host=hostSamples && 'commands' in hostSamples ? hostSamples : null;
  const {batches}=timing;
  const overhead={
    instrumentationEffect:baseline?'baseline-arm':'unevaluated',
    instrumentationEffectNote:baseline
      ?'This arm runs the seed with every instrumentation off (formal seed and DB command, no samplers). dms-formal-seed-effect.ts compares its batch times with an instrumented arm under the same conditions.'
      :'Every figure here is measured with the instrumentation on. Its effect on the seed is evaluated only by the matched comparison with a baseline arm (--seed-diagnostic-baseline, same conditions) in dms-formal-seed-effect.ts.',
    dbClockSpanNote:'medianDbClockSpanMs is the server clock span between the two clock rows of each batch: PostgreSQL time plus any psql client time between the statements (descheduling, pipe I/O). It is an upper bound on PostgreSQL time, not PostgreSQL time alone.',
    serverNote:'medianServerMs is the server-reported time of each batch: the summed log_duration of its session statements between the clock rows, joined from db.log by backend PID (per batch in seed-batch-server.jsonl). A gap between it and the clock span is time outside statement execution. log_duration is set for the diagnostic batch sessions only and adds one log line per statement.',
    dockerExecs:samplers?.dockerExecs ?? null,dbLogDockerExecs:dbLogStream?.dockerExecs ?? null,kernelLoopCpuSeconds:samplers?.kernel?.loopCpuSeconds ?? null,
    postgresLoopCpuSeconds:samplers?.postgres?.loopCpuSeconds ?? null,postgresSnapshotQueryMs:samplers?.postgres?.queryMs ?? null,
    hostCommands:host?.commands ?? null,hostSampleMs:host?.sampleMs ?? null,seedSeconds:(endedAtMs-startedAtMs)/1000,
    recorderMs:batches?.recorderMs ?? null,batches};
  json('summary.json',{status:'NOT EVALUATED',acceptance:false,attempts:[],...marked,load,arm,conditions,
    infrastructureFailure:progress.interrupted || !!progress.seedStop || collectionFailures.length>0,seedStop:progress.seedStop,...collection,overhead});
  if(progress.seedStop)throw seedError;
  checkpoint();
  if(collectionFailures.length)throw new Error('Seed diagnostic record collection failed');
}

async function seedFixture(control: RunControl, secrets: string[]) {
  const { config, root, worker, artifact, json, progress, remote, upload, checkpoint } = control;
  const seed=()=>worker(config.db,'seed',0,0,90_000_000);
  try {
    if(control.plan.instrumentSeed) {
      await instrumentFormalSeed(seedCollectors(control,secrets),seed,record=>{
        if(!control.plan.local) {
          // For SSH runs the controller's scratch holds only the raw collector streams.
          for(const directory of [root+'/sampler-raw',root]) {
            try {rmdirSync(directory);}
            catch(error) {
              if((error as NodeJS.ErrnoException).code==='ENOENT')continue;
              record.collectionFailures.push('sampler-raw: controller scratch cleanup failed');
              break;
            }
          }
        }
        progress.seedInstrumentation=record;
        if(record.collectionFailures.length)try {json('seed-instrumentation-failure.json',{collectionFailures:record.collectionFailures});}
        catch {console.error('Seed instrumentation failure record could not be written');}
        try {json('metadata.json',{...JSON.parse(readFileSync(config.output+'/metadata.json','utf8')),seedInstrumentation:record});}
        catch {console.error('Seed instrumentation metadata could not be written');}
      });
      checkpoint();
      // The collectors must finish while PostgreSQL is still running.
      if(control.plan.formalRehearsal && progress.seedInstrumentation?.collectionFailures.length)
        throw new Error('Rehearsal seed instrumentation collection failed');
      if(!control.plan.pilot)await worker(config.db,'snapshot',0,0,90_000_000);
    } else await seed();
  }
  catch(error) {
    try {
      mkdirSync(`${config.output}/formal`,{mode:0o700,recursive:true});
      await artifact(config.db,'formal/seed-timing.jsonl',`${config.output}/formal/seed-timing.jsonl`);
    } catch {
      json('seed-timing-transfer-failure.json',{remoteRoot:root,operation:'transfer:formal/seed-timing.jsonl'});
    }
    progress.operation='seed';
    throw error;
  }
  await artifact(config.db,'formal',config.output);await artifact(config.db,'deep.json',`${config.output}/deep.json`);
  // Mode 0600 seeds travel through bounded local copies or authenticated SSH.
  for(const file of ['deep.json',...Array.from({length:config.mode==='smoke'?1:10},(_,i)=>`formal/org-${i}.json`)]) {
    if(file.startsWith('formal/'))await remote(config.generator,`mkdir -p ${quote(root+'/formal')}`);
    await upload(config.generator,`${config.output}/${file}`,file);
  }
}

function recordFixture(control: RunControl, common: Awaited<ReturnType<typeof preflight>>['common'], imageId: string) {
  const { config, id, json, progress } = control;
  const { label, load, pilot, formalRehearsal, totalArms, overhead, patchSha256 } = control.plan;
  json('metadata.json',{id,mode:config.mode,label,load,pilot,limits:common.limits,sha:config.sha,harnessSha256:createHash('sha256').update(readFileSync(`${config.output}/harness.tgz`)).digest('hex'),imageDigest:imageId,scenario:config.scenario,attempts:totalArms,...(overhead?{pairs:pilot?0:formalRehearsal?1:3,patchSha256}:{}),imageArms:common.localImages?imageArms(common.localImages,control.plan):undefined,images:{postgres:common.postgres,k6:common.k6,caddy:common.caddy},sampleExtension:formalRehearsal?'Rehearsal uses the passing pilot timing':pilot?'Pilot only: 15 s ramp, 15 s warm-up, configured short core':overhead?'none; core is minute 10–15':config.mode==='formal'?'Minutes 40-44 supplement the fixed minute-10–40 core to exceed 10,000 aggregate create/renew samples at unchanged rates.':'none',tls:'Per-run Caddy internal CA; generator SSL_CERT_FILE=/ca.crt, Node NODE_EXTRA_CA_CERTS. Verification enabled.',seedInstrumentation:progress.seedInstrumentation,deferredScenarios});
}

async function runAttempt(control: RunControl, attempt: number, directory: string, results: unknown[]) {
  const { config, runtime, root, change, worker, artifact, json, checkpoint, progress } = control;
  const { pilot, overhead, formalRehearsal } = control.plan;
  change('restore');
  await worker(config.generator,'stop-generators');
  await worker(config.app,'stop-app');
  // The single pilot arm can use the freshly seeded DB without a snapshot.
  if(!pilot)await worker(config.db,'restore',attempt,0,7500000);
  await worker(config.app,overhead&&!pilot?'overhead-arm':'start-app');

  // Fixed epoch aligns warm-up and the judged core; startup misses fail the generators.
  const short=pilot||formalRehearsal?shortSchedule(Date.now(),config.pilotSeconds ?? 60):undefined;
  const epoch=short?.epoch ?? Date.now()+60000;
  const end=short?.until ?? epoch+(config.mode==='smoke'?270000:overhead?990000:2790000);
  json(`attempt-${attempt}/schedule.json`,{epoch,until:end});
  change('timing');
  const stopCpu=formalRehearsal?(runtime.sampleClientCpu ?? sampleClientCpu)(directory+'/client-cpu.jsonl'):undefined;
  let cpuGate: ReturnType<typeof busyShare> | {withinLimit:false; error:string} | undefined;
  const timing=[
    worker(config.app,'observe',attempt,end,end-Date.now()+120000),
    worker(config.db,'observe',attempt,end,end-Date.now()+120000),
    worker(config.generator,'generators',attempt,epoch,end-Date.now()+120000),
  ];
  // A failed placement check can happen while other Ubuntu workers are live.
  // Leave timing immediately so attempt cleanup can stop their groups and containers.
  let timingFailed=false;
  try {
    if(control.plan.ubuntu)await Promise.all(timing);
    else timingFailed=(await Promise.allSettled(timing)).some(result=>result.status==='rejected');
  } finally {
    if(stopCpu && short) {
      try { cpuGate=busyShare(stopCpu(),short); }
      catch(error) { cpuGate={withinLimit:false,error:error instanceof Error?error.message:'Client CPU sampling failed'}; }
      json(`attempt-${attempt}/client-cpu.json`,{from:short.from,to:short.to,limit:clientCpuBusyPercent/100,...cpuGate});
    }
  }
  checkpoint();

  change('collect');
  await worker(config.db,'durable',attempt,0,900000);
  await worker(config.app,'ship',attempt,0,300000);
  await worker(config.db,'ship',attempt,0,1200000);
  await worker(config.generator,'reduce',attempt,0,5400000);
  await artifact(config.generator,`summary-${attempt}.tgz`,`${directory}/summary.tgz`);
  await checked(runtime.exec,{program:'tar',args:['-xzf',`${directory}/summary.tgz`,'-C',directory],timeout:30000});
  if(config.downloadRaw)try {await artifact(config.generator,`raw-${attempt}.tgz`,`${directory}/raw.tgz`,true);}catch {progress.infrastructureFailure=true;json(`attempt-${attempt}/raw-download-failure.json`,{remoteArchive:`${root}/raw-${attempt}.tgz`,operation:'raw-download'});}
  if(timingFailed) {
    json(`attempt-${attempt}/infrastructure-failure.json`,{failed:true});
    throw new Error('Remote timing/observation failure');
  }
  const report=JSON.parse(readFileSync(`${directory}/judgment.json`,'utf8'));
  if(report.infrastructureFailure)progress.infrastructureFailure=true;
  if(formalRehearsal) {
    results.push({attempt,...report,...rehearsalMark,...rehearsalVerdict,clientCpu:cpuGate});
    if(!cpuGate?.withinLimit)throw new Error('Rehearsal client CPU gate failed; see client-cpu.json');
    if(!report.sustained || progress.infrastructureFailure)throw new Error('Rehearsal arm failed; inspect its receipts');
  } else results.push({attempt,...report});
  progress.outcome=report.infrastructureFailure?'infrastructure-failed':'evaluated';
}

async function retainAttempt(control: RunControl, attempt: number) {
  const { config, hosts, root, worker, json, progress } = control;
  // Verify every previous command group is stopped before retention or retry.
  await Promise.all(hosts.map(host=>worker(host,'stop-workers',attempt,0,60000)));
  if(control.plan.ubuntu)await worker(config.generator,'stop-generators',attempt,0,60000);
  await worker(config.db,'stop-copy',attempt,0,60000);
  const retained=await Promise.allSettled(hosts.map(host=>worker(host,'retain-raw',attempt,0,2400000)));
  await Promise.all(hosts.map(host=>worker(host,'stop-workers',attempt,0,60000)));
  if(retained.some(row=>row.status==='rejected')) {progress.infrastructureFailure=true;json(`attempt-${attempt}/raw-retention-failure.json`,{remoteRoot:root,operation:'retain-raw',roles:retained.map((row,i)=>({role:['app','db','generator'][i],ok:row.status==='fulfilled'})),retained:'Uncompressed remote evidence on failed hosts; compression failed'});}
}

async function runAttempts(control: RunControl, results: unknown[]) {
  const { config, json, progress, status } = control;
  const { totalArms, label, overhead, formalRehearsal } = control.plan;
  for(progress.attempt=1;progress.attempt<=totalArms;progress.attempt++) {
    const attempt = progress.attempt;
    if(!canStartAttempt(config)) {progress.infrastructureFailure=true;progress.lastError='Insufficient time before deadline for next attempt and cleanup';results.push({attempt,status:'not started',operation:'deadline-admission',acceptance:false});break;}
    requireHeadroom(config.output,2*GiB);progress.outcome='running';
    const directory=`${config.output}/attempt-${attempt}`;mkdirSync(directory,{mode:0o700});
    try {
      await runAttempt(control,attempt,directory,results);
    } catch(error) {
      if(progress.interrupted)throw error;
      progress.infrastructureFailure=true;progress.outcome='infrastructure-failed';progress.lastError=error instanceof Error?error.message:'Attempt infrastructure/evidence failure';status();
      if(formalRehearsal) {
        json(`attempt-${attempt}/stop.json`,{...rehearsalVerdict,operation:progress.operation,error:progress.lastError});
        throw error;
      }
      const failed={attempt,...judge({},config.mode,config.scenario),label,operation:progress.operation,error:progress.lastError};
      json(`attempt-${attempt}/judgment.json`,failed);
      writeFileSync(`${directory}/judgment.md`,renderJudgment(failed,config.scenario),{mode:0o600});
      results.push(overhead?{arm:undefined,metrics:{},samples:{},conditions:{},imageDigest:'',reasons:[progress.lastError]}:failed);
      if(control.plan.ubuntu && error instanceof PlacementError)throw error;
    } finally {
      if(!progress.interrupted)await retainAttempt(control,attempt);
    }
    if(formalRehearsal && progress.infrastructureFailure)throw new Error('Rehearsal raw retention failed');
    json('summary.json',{label,acceptance:false,attempts:results,deferredScenarios,...(formalRehearsal?rehearsalVerdict:{})});
  }
}

async function retainHostEvidence(control: RunControl) {
  const { config, runtime, root, roleRoot, hosts, change, remote, artifact, json, progress } = control;
  const { local } = control.plan;
  change('retain');
  for(const [host,index] of hosts.map((host,index)=>[host,index] as const)) {
    const destination=`${config.output}/host-${index}`;mkdirSync(destination,{mode:0o700});
    // Avoid copying the huge local DB directories; all SQL/plan/cap/seed evidence is at root.
    if(local)await checked(runtime.exec,{program:'tar',args:['-czf',roleRoot(host)+'/evidence.tgz','-C',roleRoot(host),...readdirSync(roleRoot(host)).filter(f=>!f.endsWith('.tgz')&&lstatSync(roleRoot(host)+'/'+f).isFile())],timeout:120000});
    else await remote(host,`find ${quote(root)} -maxdepth 1 -type f ! -name '*.tgz' -print0 | tar --null -T - -czf ${quote(root+'/evidence.tgz')}`,120000);
    try {await artifact(host,'evidence.tgz',`${destination}/evidence.tgz`);}catch {progress.infrastructureFailure=true;json(`host-${index}/transfer-failure.json`,{operation:'retain',remoteRoot:root});}
  }
}

function writeRunSummary(control: RunControl, results: unknown[]) {
  const { config, json } = control;
  const { overhead, pilot, label, formalRehearsal } = control.plan;
  if(formalRehearsal) {
    json('summary.json',{...rehearsalVerdict,attempts:results,infrastructureFailure:control.progress.infrastructureFailure});
    return;
  }
  const comparison=overhead&&!pilot?judgeOverhead(results as OverheadArm[],control.plan.ubuntu):undefined;
  json('summary.json',{...(comparison?{status:comparison.status,overhead:comparison}:{}),
    ...(control.plan.ubuntu && control.progress.infrastructureFailure?{status:'NOT EVALUATED',infrastructureFailure:true}:{}),
    label,acceptance:false,attempts:results,deferredScenarios,requiredScenarios:['main','held200'],scenarioAcceptance:scenarioAcceptance(results.map((row)=>({...row as {attempt:number;acceptance:boolean},scenario:config.scenario,mode:config.mode})),deferredScenarios),reason:'Acceptance requires main and held200, each with three consecutive passing formal attempts, and all deferred scenarios; missing evidence is NOT EVALUATED.'});
}

export async function run(config:Config, runtime:Runtime=defaultRuntime) {
  if(config.prepareImage)throw new Error('Use image preparation before running a measurement');
  if(config.checkStartSpace)throw new Error('Use --check-start-space separately from a measurement');
  const plan = planRun(config,runtime.startSpace?.platform);
  requireStartHeadroom(config,runtime.startSpace);
  const { label, design, overhead, diagnostic, pilot, marked, patchSha256 } = plan;
  if(!isMixedScenario(config.scenario) && !overhead && config.scenario!=='smoke') {
    mkdirSync(config.output,{mode:0o700});
    const summary={scenario:config.scenario,label,status:'NOT EVALUATED',acceptance:false,reason:'Deferred scenario; not implemented.',...(config.scenario==='pool-overhead'?{design}:{})};
    writeFileSync(`${config.output}/summary.json`,JSON.stringify(summary,null,2),{mode:0o600});
    return {...summary,infrastructureFailure:false,attempts:[]};
  }
  const id=`dm-formal-${randomUUID()}`, machine=plan.ubuntu?(runtime.readUbuntuMachine ?? ubuntuMachine)():undefined;
  const release=plan.ubuntu?await claimUbuntuHost(runtime.exec,resolve(import.meta.dirname,'..'),id):undefined;
  let control: RunControl;
  try {
    // Unattached anonymous volumes have no run label. Diff the locked daemon's inventory across the run.
    const volumesBefore=plan.ubuntu && overhead?new Set(await anonymousVolumes(runtime.exec)):undefined;
    control=createRunControl(config,runtime,plan,id,machine,volumesBefore);
  }
  catch(error){
    try {release?.();} catch { /* Keep the initialization error. */ }
    throw error;
  }
  const { change, json, progress, finish } = control;
  const results:unknown[]=[];
  let runFailed=false;
  try {
    const fixture = await preflight(control);
    const imageId = await startServices(control,fixture.common.localImages);
    change('seed');
    if(diagnostic) {
      await collectSeedDiagnostic(control,fixture,imageId);
      return {scenario:config.scenario,acceptance:false,infrastructureFailure:progress.statusWriteFailed,attempts:results};
    }
    await seedFixture(control,[fixture.common.dbPassword,fixture.common.appPassword,fixture.common.setupToken]);
    recordFixture(control,fixture.common,imageId);
    await runAttempts(control,results);
    if(pilot)json('pilot.json',{pilot:true,acceptance:false,...results[0] as object});
    if(overhead && !pilot && !plan.formalRehearsal)json('overhead-comparison.json',{...judgeOverhead(results as OverheadArm[],control.plan.ubuntu),design,patchSha256,sha:config.sha});
    await retainHostEvidence(control);
    writeRunSummary(control,results);
  } catch(error) {
    runFailed=true;
    progress.lastError=diagnostic && !(error instanceof ImageSetupError)?failureDetails(error).message:error instanceof Error?error.message:'Runner failed';
    const {phase, attempt, lastError, seedStop} = progress;
    if(phase==='verify-images')progress.outcome='setup-failure';
    try {
      json('failure.json',{label,phase,attempt,lastError,acceptance:false,...(progress.outcome==='setup-failure'?{outcome:progress.outcome}:{}),
        ...(diagnostic?{status:'NOT EVALUATED',seedStop,...marked}:{}),...(plan.ubuntu?{status:'NOT EVALUATED',infrastructureFailure:true}:{})});
      if((phase==='seed' && !diagnostic) || (plan.ubuntu && (!diagnostic || !existsSync(`${config.output}/summary.json`))))
        json('summary.json',{status:'NOT EVALUATED',acceptance:false,infrastructureFailure:true,attempts:results,phase,reason:lastError,...(overhead?{design}:{}),...(plan.formalRehearsal?{...rehearsalVerdict,stopReason:lastError}:{})});
    } catch (recordError) { if(!plan.ubuntu)throw recordError; }
    throw error;
  } finally {
    try {
      await finish();
      release?.();
    } catch(error) { if(!plan.ubuntu || !runFailed)throw error; }
    finally {
      if(plan.formalRehearsal && existsSync(`${config.output}/${rehearsalReceipt}`))markRehearsalOutput(config.output);
    }
  }
  return {scenario:config.scenario,acceptance:false,infrastructureFailure:progress.infrastructureFailure||progress.statusWriteFailed,attempts:results};
}

function reportError(error:unknown,fallback:string) {
  if(error instanceof HeadroomError)console.error(`${error.message} (required ${error.requiredBytes} bytes, observed ${error.observedBytes ?? 'unavailable'}).`);
  else if(error instanceof UbuntuPreflightError || error instanceof PlacementError || error instanceof BaselinePatchError)console.error(error.message);
  else console.error(fallback);
  return 1;
}

export async function runCli(args:string[],startSpace?:StartSpaceProbe) {
  try {
    const checkout=resolve(import.meta.dirname,'..'),config=readRunConfig(args,checkout);
    if(config.checkStartSpace) {
      planRun(config,startSpace?.platform);
      requireStartHeadroom(config,startSpace);
      return 0;
    }
    if(config.prepareImage) {
      planRun(config,startSpace?.platform);
      const abort=new AbortController(),stop=()=>abort.abort();
      process.once('SIGINT',stop);process.once('SIGTERM',stop);
      return prepareImages(config,checkout,execute,abort.signal,startSpace).then(pins=>{
        console.log(JSON.stringify(config.formalRehearsal?markRehearsal(pins):pins,null,2));
        return 0;
      }).catch(error=>reportError(error,error instanceof Error?error.message:'Image preparation failed'))
        .finally(()=>{process.off('SIGINT',stop);process.off('SIGTERM',stop);});
    }
    return run(config).then(result=>result.infrastructureFailure?1:config.formalRehearsal?0:config.seedDiagnostic?0:config.pilot?(result.attempts[0] as {sustained?:boolean})?.sustained?0:2:2)
      .catch(error=>reportError(error,'DM formal run failed; inspect private status.json and failure.json'));
  }
  catch(error){return reportError(error,error instanceof Error?error.message:'Invalid config');}
}

if(process.argv[1]===import.meta.filename) {
  runCli(process.argv.slice(2)).then(code=>{process.exitCode=code;});
}
