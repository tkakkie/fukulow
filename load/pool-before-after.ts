import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, cpus, totalmem, platform, arch, release, hostname } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { outsideCheckout } from './proxy-target.ts';
import { bCommit, parseArgs, usage } from './pool-before-after-args.ts';
import { assertGeneratorVuCap, generatorConfig, generatorMetadata } from './pool-before-after-config.ts';
import { diagnosticACommit, diagnosticLabel, diagnosticNotes, diagnosticScope, diagnosticSequence, diagnosticTimeoutNotes } from './pool-before-after-diagnostic-plan.ts';
import { stageCoverageMetadata, summarizeStages } from './pool-before-after-diagnostic-coverage.ts';
import { diagnosticTelemetry } from './pool-before-after-diagnostic-telemetry.ts';
import { removeGenerator, saveGeneratorExit } from './pool-before-after-generator.ts';
import { condition, minimumRows, planQuery, planReasons, statsQuery, statsReasons } from './pool-before-after-analyze.ts';
import { plan, sequence as runSequence, settings, scope as formalScope, timeoutNote, judgeAll, overall, rehearsalChecks, rehearsalForecast, runProblems, validity, type Run, type Arm, type Counts } from './pool-before-after-summary.ts';
import { assertDockerHeadroom } from './harness-core/host.ts';
import type { NativeSessionResponse, SetupRequest, Channel, CreateChannelRequest } from '../web/src/api-schema.d.ts';
const exec=promisify(execFile);
const args=process.argv.slice(2);
if(args.includes('--help')) {
  console.log(`${formalScope}\n${usage}\n--a-commit requires exactly 40 lowercase hexadecimal characters and must resolve to a commit other than B (956f91e).\nFull: 12 fresh runs, sends and mixed; three B/A, A/B, B/A pairs per scenario.\nSmoke: B only, sends only, 50/s for 10 s; never comparison evidence.\nRehearsal: the full plan, one B and one A run per scenario with every validity check; never evidence.\nDiagnostic (Linux only): four fresh first-step cells with telemetry, one attempt each. ${diagnosticLabel}. A must be ${diagnosticACommit}.`);
  process.exit(0);
}
const {out,mode,aCommit}=parseArgs(args);
const diagnostic=mode==='diagnostic';
if(diagnostic && platform()!=='linux') throw new Error('--diagnostic requires a Linux host with local Docker for /proc and cgroup v2 telemetry.');
if(diagnostic && aCommit!==diagnosticACommit) throw new Error(`--diagnostic requires --a-commit ${diagnosticACommit}`);
const scope=diagnostic?diagnosticScope:formalScope;
const output=outsideCheckout(out);
if(existsSync(output)) throw new Error('Output directory already exists');
if(process.version!=='v26.13.1') throw new Error('Use Node 26.13.1');
const smoke=mode==='smoke';
const rehearsal=mode==='rehearsal';
const generatorPlan=generatorMetadata(smoke);
const diagnosticPlans=new Map((diagnostic?diagnosticSequence:[]).map(cell=>[cell.id,generatorConfig(false,cell.scenario==='mixed',cell.workload)]));
if(diagnostic) {
  for(const [id,config] of diagnosticPlans) assertGeneratorVuCap(config.scenarios,id);
} else {
  assertGeneratorVuCap(generatorPlan.send,'send');
  if(!smoke) assertGeneratorVuCap(generatorPlan.mixed,'mixed');
}
const sequence=mode==='diagnostic'?diagnosticSequence:runSequence(mode);
const stepsPlan=plan(smoke,diagnostic);
const diagnosticSettings={...settings,rates:[settings.rates[0]],drainSeconds:settings.timeoutSeconds+1};
const diagnosticTags={scope,label:diagnosticLabel,evidence:false};
const generatorMemoryLimit=`${generatorPlan.budgetMiB}m`;
const command=(file:string,args:string[],input?:string,env=process.env)=>execFileSync(file,args,{input,env,encoding:'utf8',maxBuffer:64*1024*1024,stdio:['pipe','pipe','pipe']}).trim();
const B=command('git',['rev-parse','--verify',`${bCommit}^{commit}`]);
let A:string|undefined;
if(aCommit!==undefined) {
  try {
    A=command('git',['rev-parse','--verify',`${aCommit}^{commit}`]);
  } catch(error) {
    throw new Error(`--a-commit ${aCommit} does not resolve to a commit.`,{cause:error});
  }
  if(A!==aCommit) throw new Error(`--a-commit ${aCommit} is not a commit object (it resolves to ${A}).`);
  if(A===B) throw new Error('--a-commit must differ from B (956f91e).');
}
const commits={B,A};
mkdirSync(output,{recursive:true});
const scratch=mkdtempSync(`${tmpdir()}/pool196-`);
const project=`pool196-${Date.now()}-${randomUUID().slice(0,8)}`;
const k6Tag=`${project}-k6`;
const k6Dockerfile='load/move/k6-diagnostic.Dockerfile';
const docker=(...args:string[])=>command('docker',args);
const save=(path:string,data:unknown)=>writeFileSync(path,JSON.stringify(data,null,2));
const images:Partial<Record<Arm,string>>={};
const runs:Run[]=[];
const cells=diagnosticSequence.map(({id,arm,description})=>({id,arm,description,
  status:'not started' as 'not started'|'complete'|'invalid'|'failed',telemetryFailures:0}));
const cleanupErrors:string[]=[];
let activeCompose:string[]|undefined;
let activeEnv:NodeJS.ProcessEnv|undefined;
let generator:ChildProcess|undefined;
let generatorName:string|undefined;
let interrupted=false;
const stop=()=>{interrupted=true;generator?.kill('SIGTERM'); if(generatorName) {try{docker('kill',generatorName);}catch{/* finally cleans up */}}};
process.on('SIGINT',stop);process.on('SIGTERM',stop);
const check=()=>{if(interrupted)throw new Error('Interrupted');};
const summary=(complete=false)=>{const judgement=judgeAll(runs,complete&&mode==='formal');
  return {scope,timeoutNote,poolAcquireTimeouts:'NOT EVALUATED',smoke,rehearsal,...(rehearsal?{evidence:false,checks:rehearsalChecks(runs),forecast:rehearsalForecast(runs)}:{}),runs,
  judgement,overall:overall(judgement),cleanupErrors};};
const saveSummary=(complete=false, final=false)=> {
  if(diagnostic) {
    save(`${output}/summary.json`,{...diagnosticTags,commits,...diagnosticNotes,cells,cleanupErrors,complete});
    return;
  }
  const report=summary(complete);
  if(final) rehearsalClean=rehearsal&&complete&&(report.checks??[]).every(c=>!c.problems.length);
  save(`${output}/summary.json`,final?{...report,complete,...(rehearsal?{rehearsalClean}:{})}:report);
};
let failed=false;
let rehearsalClean=false;
// Docker Desktop volumes live in its VM; probe that disk before building (load/harness-core/README.md).
const postgresImage=/image: (postgres:\S+)/.exec(readFileSync('load/compose.yml','utf8'))?.[1];
if(!postgresImage) throw new Error('No Postgres image in load/compose.yml');
try {
  // Compose pulls this pinned image anyway; make it present first so the probe (--pull never) works on a cold cache.
  try { docker('image','inspect',postgresImage); } catch { docker('pull',postgresImage); }
  const headroom=assertDockerHeadroom(postgresImage,(smoke?5:20)*1024**3);
  const harnessFiles=['load/pool-before-after.ts','load/pool-before-after-args.ts','load/pool-before-after-load.ts','load/pool-before-after-config.ts','load/pool-before-after-summary.ts','load/pool-before-after-analyze.ts','load/throughput-summary.ts','load/seed.ts','load/compose.yml','deploy/init-db-roles.sh','deploy/db-roles.sql','deploy/db-role-settings.sql','deploy/db-grants.sql'];
  harnessFiles.push('load/pool-before-after-generator.ts',k6Dockerfile,'load/move/k6-exact-arrivals.patch');
  if(diagnostic) harnessFiles.push('load/harness-core/cpusets.ts',
    ...['plan','telemetry','linux','logs','pg','counters','coverage','placement'].map(part=>`load/pool-before-after-diagnostic-${part}.ts`));
  const design=diagnostic?{...diagnosticTags,...diagnosticNotes,...stageCoverageMetadata,harnessCondition:condition,commits,aCommit:{given:aCommit,source:'--a-commit'},
    settings:diagnosticSettings,scenarios:diagnosticSequence,poolTimeouts:diagnosticTimeoutNotes,
    generator:{budgetMiB:generatorPlan.budgetMiB,vuCap:generatorPlan.vuCap,socketOptions:generatorPlan.socketOptions,
      cells:Object.fromEntries(diagnosticPlans)},
    sampling:'One-second Unix ms samples on the existing harness clock, the app pool sampler, and the generator scenario clock.',
    poolStats:'A emits v3 stats per pool. B emits no pool_stats. Diagnostic telemetry does not affect outcome validity.',
  }:{scope,harnessCondition:condition,timeoutNote,commits,...(aCommit===undefined?{}:{aCommit:{given:aCommit,source:'--a-commit'}}),settings,smoke,rehearsal,scenarios:{send:'sends only',mixed:'sends + 500 Channel-list reads/s + 20 correct sign-ins/s'},
    memberArithmetic:'4000 Members; max 2000 sends/s / 4000 = 0.5 sends/s/Member; round robin returns every 2 s; default bucket burst 10, refill 1/s unchanged.',
    poolTimeouts:'Both: SQLx PoolTimedOut -> ApiError::from -> HTTP 500, ErrorBody.error="internal error"; stderr database operation failed: pool timed out while waiting for an open connection. Logs have no request ID, include background/late failures: per-request counts NOT EVALUATED. No server patches.',
    workload:'THROUGHPUT_SCENARIO=many equivalent: 200 public Channels, index % 200; Member index % 4000; no subscribers. Open arrival k6, each send step 60 s, 11 s drains; reader 2/s continuous including drains. Success latency includes drain, successful requests only.',
    generator:generatorPlan,
    sampling:'1 s /proc/1/stat CPU ticks (100 Hz, 100%=one core), /proc/1/status RSS; pg_stat_activity app-role client connections including idle and active separately; sampler excluded. Gaps >2.5 s or sampling errors invalidate.'};
  save(`${output}/metadata.json`,{...design,
    node:process.version,machine:{platform:platform(),arch:arch(),release:release(),hostname:hostname(),cpus:cpus(),memory:totalmem()},
    dockerHeadroom:headroom,
    ...(diagnostic?{}:{docker:JSON.parse(docker('info','--format','{"version":{{json .ServerVersion}},"cpus":{{json .NCPU}},"memory":{{json .MemTotal}}}'))}),
    harnessCommit:command('git',['rev-parse','HEAD']),dirty:command('git',['status','--porcelain']),
    harnessHashes:Object.fromEntries(harnessFiles.map(p=>[p,createHash('sha256').update(readFileSync(p)).digest('hex')]))});
  writeFileSync(`${output}/harness.patch`,command('git',['diff','HEAD']));
  for(const arm of (smoke?['B']:['B','A']) as Arm[]) {
    check();
    const commit=commits[arm];
    if(!commit) throw new Error(`Missing commit for arm ${arm}`);
    const source=`${scratch}/${arm}`;
    mkdirSync(source);
    command('git',['archive','--format=tar',`--output=${scratch}/${arm}.tar`,commit]);
    command('tar',['-xf',`${scratch}/${arm}.tar`,'-C',source]);
    const tag=`${project}-${arm.toLowerCase()}`;
    console.log(`${scope}: building ${arm} ${commit}`);
    // Child output stays in an external file; no server source is changed.
    try {
      const log=await exec('docker',['build','--label',`org.opencontainers.image.revision=${commit}`,'-t',tag,source],{maxBuffer:64*1024*1024});
      writeFileSync(`${output}/build-${arm}.log`,log.stdout+log.stderr);
    } catch(error) {
      const log=error as {stdout?:string;stderr?:string};
      writeFileSync(`${output}/build-${arm}.log`,(log.stdout??'')+(log.stderr??''));
      throw new Error('Image build failed');
    }
    images[arm]=docker('image','inspect','--format','{{.Id}}',tag);
  }
  check();
  const k6Base=command('make',['-s','load-image']);
  // Stock k6 can dispatch ticks beyond the duration when the deadline fires late.
  // Reuse the checked-in executor patch so overrun is prevented before issuing HTTP.
  try {
    const log=await exec('docker',['buildx','build','--load','--tag',k6Tag,'--build-arg',`K6_IMAGE=${k6Base}`,
      '-f',k6Dockerfile,'load/move'],{maxBuffer:16*1024*1024});
    writeFileSync(`${output}/build-k6.log`,log.stdout+log.stderr);
  } catch(error) {
    const log=error as {stdout?:string;stderr?:string};
    writeFileSync(`${output}/build-k6.log`,(log.stdout??'')+(log.stderr??''));
    throw new Error('Generator image build failed');
  }
  const k6Id=docker('image','inspect','--format','{{.Id}}',k6Tag);
  save(`${output}/images.json`,{...(diagnostic?diagnosticTags:{scope}),commits,images,k6:k6Tag,k6Base,k6Id});
  for(const cell of sequence) {
    check();
    const diagnosticCell='id' in cell?cell:undefined;
    const id=diagnosticCell?.id??`${cell.scenario}-${cell.pair}-${cell.arm}`;
    const cellStatus=cells.find(row=>row.id===id);
    const diagnosticConfig=diagnosticPlans.get(id);
    const dir=`${output}/${id}`;mkdirSync(dir);
    const privateDir=`${scratch}/${id}`;mkdirSync(privateDir,{mode:0o700});
    const env:NodeJS.ProcessEnv={PATH:process.env.PATH,HOME:process.env.HOME,DOCKER_HOST:process.env.DOCKER_HOST,DOCKER_CONTEXT:process.env.DOCKER_CONTEXT,
      LOAD_PROJECT:`${project}-${id.toLowerCase()}`,LOAD_PORT:'18196',LOAD_DB_PASSWORD:randomUUID(),LOAD_APP_PASSWORD:randomUUID(),
      LOAD_SETUP_TOKEN:randomUUID(),LOAD_APP_IMAGE:images[cell.arm],LOAD_SERVER_SOURCE:`${scratch}/${cell.arm}`,LOAD_SEND_BURST:'10',LOAD_SEND_REFILL_PER_SECOND:'1'};
    const override=`${privateDir}/compose.json`;
    save(override,{services:{app:{environment:{FUKULOW_CLIENT_IP_HEADER:'x-load-client-ip',FUKULOW_TRUSTED_PROXIES:'0.0.0.0/0,::/0',
      ...diagnosticCell?.appEnvironment},
      // Diagnostic cells read pool_stats from docker logs; keep A's per-request lines from rotating them out.
      ...(diagnosticCell?{logging:{driver:'json-file',options:{'max-size':'100m','max-file':'3'}}}:{})}}});
    const compose=['compose','--env-file','/dev/null','-p',env.LOAD_PROJECT!,'-f',resolve('load/compose.yml'),'-f',override];
    activeCompose=compose;activeEnv=env;
    const dc=(...args:string[])=>command('docker',[...compose,...args],undefined,env);
    const sql=(query:string,user='fukulow')=>command('docker',[...compose,'exec','-T','db','psql','-X','-q','-v','ON_ERROR_STOP=1','-U',user,'-d','fukulow','-At'],query,env);
    let timer:ReturnType<typeof setInterval>|undefined;
    let pending:Promise<void>|undefined;
    const samples:{at:number;cpuTicks:number;rssKiB:number;connections:number;active:number;cpuPercent:number|null}[]=[];
    // Failed samples are counted per step by time; a sample skipped while the previous one runs only widens the gap, which validity bounds.
    const sampleErrorTimes:number[]=[];
    let startMs:number|undefined;
    let result:(Omit<Run,'pair'|'arm'|'scenario'|'smoke'|'reader'> & {lanes:unknown[];continuousReaderComplete:boolean;runMetrics:Record<string,Counts>})|undefined;
    const telemetry=diagnosticCell?diagnosticTelemetry(dir,cell.arm,env):undefined;
    let app:string|undefined,db:string|undefined,launchAt:number|undefined,endAt:number|undefined,workloadEndAt:number|undefined;
    let stdout='',stderr='';
    let stage='stack startup';
    let diagnosticOutcome:unknown;
    let diagnosticError:string|undefined;
    try {
      console.log(`${scope}: starting ${id}`);
      dc('up','-d','--no-build','--wait');check();
      const appId=app=dc('ps','-q','app'),dbId=db=dc('ps','-q','db');
      if(telemetry) await telemetry.prepare(appId,dbId);
      check();
      stage='fixture seed or preflight';
      const base='http://127.0.0.1:18196';
      const password=randomUUID();
      async function post(path:string,body:unknown,expected:number,token?:string) {
        const response=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{})},
          body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
        if(response.status!==expected)throw new Error(`Seed ${path} status ${response.status}`);
        return response.json();
      }
      const setup:SetupRequest={email:'seed@example.invalid',password,name:'Load Owner',organization_name:'Organization A',setup_token:env.LOAD_SETUP_TOKEN!};
      await post('/api/v1/setup',setup,201);
      const owner=await post('/api/v1/native/session',{email:'seed@example.invalid',password},200) as NativeSessionResponse;
      const organization=owner.identity.organizations[0].organization_id;
      const tokens=Array.from({length:settings.members},()=>randomBytes(32).toString('hex'));
      // Disposable fixture only: copy one genuine Argon2 hash, seed distinct Members/sessions.
      sql(`BEGIN;
        INSERT INTO accounts(id,email,password_hash) SELECT gen_random_uuid(),'member-'||n||'@example.invalid',password_hash FROM accounts CROSS JOIN generate_series(0,3999) n WHERE email='seed@example.invalid';
        INSERT INTO users(organization_id,id,account_id,name,role) SELECT '${organization}',gen_random_uuid(),id,'Load Member','member' FROM accounts WHERE email LIKE 'member-%';
        INSERT INTO account_sessions(token_hash,account_id) VALUES ${tokens.map((t,i)=>`(sha256(convert_to('${t}','UTF8')),(SELECT id FROM accounts WHERE email='member-${i}@example.invalid'))`).join(',')};
        INSERT INTO organizations(organization_id,name) VALUES(gen_random_uuid(),'Organization B');
        INSERT INTO accounts(id,email,password_hash) SELECT gen_random_uuid(),'reader@example.invalid',password_hash FROM accounts WHERE email='seed@example.invalid';
        INSERT INTO users(organization_id,id,account_id,name,role) SELECT o.organization_id,gen_random_uuid(),a.id,'Reader','owner' FROM accounts a CROSS JOIN organizations o WHERE a.email='reader@example.invalid' AND o.name='Organization B'; COMMIT;`);
      const reader=await post('/api/v1/native/session',{email:'reader@example.invalid',password},200) as NativeSessionResponse;
      const otherOrganization=reader.identity.organizations[0].organization_id;
      const channels:string[]=[];
      for(let i=0;i<settings.channels;i++) {
        const body:CreateChannelRequest={name:`load-${i}`,visibility:'public'};
        channels.push((await post(`/api/v1/orgs/${organization}/channels`,body,201,owner.token) as Channel).id);
      }
      // #519: the same step on both arms, after every seed write has committed and before any load.
      const seedCheck:{condition:string;vacuumStarted?:string;tables?:unknown;plans?:Record<string,unknown>;statsFailures:string[];planFailures:string[];error?:string}=
        {condition,statsFailures:[],planFailures:[]};
      try {
        const vacuumStarted=sql('SELECT clock_timestamp()');seedCheck.vacuumStarted=vacuumStarted;
        sql('VACUUM (ANALYZE);');
        const tableStats=JSON.parse(sql(statsQuery(vacuumStarted)));seedCheck.tables=tableStats;
        seedCheck.statsFailures=statsReasons(tableStats,minimumRows(settings.members,settings.channels));
        seedCheck.plans={};
        for(const mode of ['force_custom_plan','force_generic_plan'] as const) {
          const p=JSON.parse(sql(planQuery(organization,tokens[0],mode),'fukulow_app'));seedCheck.plans[mode]=p;
          seedCheck.planFailures.push(...planReasons(p).map(r=>`${mode}: ${r}`));
        }
      } catch(error) {
        // The plan probe's SQL carries a Session token; keep it out of the artifact.
        seedCheck.error=String(error).replaceAll(tokens[0],'<token>').replace(/[0-9a-f]{64}/g,'<hex64>').slice(0,2000);
      }
      save(`${dir}/seed-statistics.json`,seedCheck);
      const {statsFailures,planFailures}=seedCheck;
      if(seedCheck.error)throw new Error('Seed statistics check failed');
      if(statsFailures.length||planFailures.length)throw new Error('Seed statistics check failed');
      for(const [org,token] of [[organization,tokens[0]],[otherOrganization,reader.token]]) {
        const r=await fetch(`${base}/api/v1/orgs/${org}/channels`,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(10000)});
        if(r.status!==200)throw new Error('Fixture preflight failed');await r.arrayBuffer();
      }
      save(`${privateDir}/data.json`,{organization,otherOrganization,reader:reader.token,password});
      save(`${privateDir}/channels.json`,channels);
      save(`${privateDir}/tokens.json`,tokens);
      save(`${dir}/metadata.json`,{...(diagnosticCell?{...diagnosticTags,...diagnosticNotes,settings:{...diagnosticSettings,
        readRate:cell.scenario==='mixed'?settings.readRate:0,signinRate:diagnosticCell.workload==='signin'?settings.signinRate:0},
        timeoutNote:diagnosticTimeoutNotes[cell.arm],
        generator:diagnosticConfig}:{scope,settings,smoke,rehearsal}),harnessCondition:condition,...cell,commit:commits[cell.arm],
        appImage:docker('inspect','--format','{{.Image}}',appId),dbImage:docker('inspect','--format','{{.Image}}',dbId),
        dbSettings:sql("SELECT name||'='||setting FROM pg_settings WHERE name IN ('max_connections','shared_buffers','statement_timeout','lock_timeout') ORDER BY name"),
        roleSettings:sql("SELECT rolname,rolconfig FROM pg_roles WHERE rolname IN ('fukulow','fukulow_app')"),started:new Date().toISOString()});
      stage='generator launch or execution';
      check();
      const sample=()=> {
        const at=Date.now();
        if(launchAt!==undefined && generatorName) telemetry?.sample(at,appId,dbId,generatorName);
        if(pending) return;
        pending=Promise.all([
          exec('docker',['exec',appId,'cat','/proc/1/stat','/proc/1/status'],{env}),
          exec('docker',['exec',dbId,'psql','-X','-U','fukulow','-d','fukulow','-Atc',"SELECT count(*),count(*) FILTER (WHERE state='active') FROM pg_stat_activity WHERE datname=current_database() AND usename='fukulow_app' AND backend_type='client backend' AND pid<>pg_backend_pid()"],{env}),
        ]).then(([proc,pg])=> {
          const fields=proc.stdout.slice(proc.stdout.indexOf(')')+2).split(/\s+/);
          const cpuTicks=Number(fields[11])+Number(fields[12]);
          const rssKiB=Number(proc.stdout.match(/^VmRSS:\s+(\d+)/m)?.[1]);
          const [connections,active]=pg.stdout.trim().split('|').map(Number);
          if(![cpuTicks,rssKiB,connections,active].every(Number.isFinite))throw new Error('Invalid sample');
          const previous=samples.at(-1);
          samples.push({at,cpuTicks,rssKiB,connections,active,cpuPercent:previous?(cpuTicks-previous.cpuTicks)*1000/(at-previous.at):null});
        }).catch(()=>{sampleErrorTimes.push(at);}).finally(()=>{pending=undefined;});
      };
      sample();timer=setInterval(sample,1000);
      generatorName=`${project}-generator`;
      launchAt=Date.now();
      // Run as the host user: the 0700 fixture dir is unreadable to k6's default uid on Linux (#519).
      generator=spawn('docker',['run','--name',generatorName,'--network',`${env.LOAD_PROJECT}_default`,...generatorPlan.socketOptions,
        '--memory',generatorMemoryLimit,'--memory-swap',generatorMemoryLimit,'--user',`${process.getuid!()}:${process.getgid!()}`,
        '-v',`${resolve('.') }:/work:ro`,'-v',`${privateDir}:/fixture:ro`,'-w','/work',
        '-e','BASE_URL=http://app:8080','-e',`POOL_SMOKE=${smoke?'1':'0'}`,'-e',`POOL_SCENARIO=${cell.scenario}`,
        ...(diagnosticCell?['-e',`POOL_DIAGNOSTIC=${diagnosticCell.workload}`]:[]),k6Id,'run',
        ...(diagnosticCell?['--log-format=raw']:[]),'load/pool-before-after-load.ts'],{env,stdio:['ignore','pipe','pipe']});
      // POOL_RESULT is parsed from stdout alone so stderr chunks can never split it.
      generator.stdout!.on('data',(chunk:Buffer)=>{stdout+=chunk.toString();});
      generator.stderr!.on('data',(chunk:Buffer)=>{
        stderr+=chunk.toString();
        if(telemetry && workloadEndAt===undefined && /^POOL_PLACEMENT_END\r?$/m.test(stderr)) {
          workloadEndAt=Date.now();
          clearInterval(timer);timer=undefined;
          telemetry.captureEndPlacement(appId,dbId,generatorName);
        }
      });
      const code=await new Promise<number|null>((done,reject)=>{generator!.on('error',reject);generator!.on('close',done);});
      endAt=Date.now();
      saveGeneratorExit(dir,docker,generatorName,code);
      clearInterval(timer);timer=undefined;await pending;
      writeFileSync(`${dir}/generator.log`,stderr);writeFileSync(`${dir}/generator.stdout.log`,stdout);
      const marker=(stderr+'\n'+stdout).match(/POOL_START (\d+)/);startMs=marker?Number(marker[1]):undefined;
      if(code!==0)throw new Error('Generator failed');
      stage='generator outcome parsing';
      const line=stdout.split('\n').find(l=>l.startsWith('POOL_RESULT '));
      if(line)result=JSON.parse(line.slice(12));
      if(!result||!startMs)throw new Error('Missing/failed generator evidence');
      check();
      const metric=(values:number[])=>({mean:values.length?values.reduce((a,b)=>a+b,0)/values.length:null,peak:values.length?Math.max(...values):null});
      const resources=(from:number,to:number)=> {
        const selected=samples.filter(s=>s.at>=from&&s.at<to);
        const times=[from,...selected.map(s=>s.at),to];
        const maxSampleGapMs=Math.max(...times.slice(1).map((t,i)=>t-times[i]));
        return {samples:selected.length,maxSampleGapMs,cpuPercent:metric(selected.flatMap(s=>s.cpuPercent===null?[]:[s.cpuPercent])),rssKiB:metric(selected.map(s=>s.rssKiB)),
          dbConnectionsInUse:metric(selected.map(s=>s.connections)),dbActive:metric(selected.map(s=>s.active))};
      };
      const steps=result.steps.map((r,i)=>{
        const step=stepsPlan[i];
        const stats=resources(startMs!+step.startSeconds*1000,startMs!+(step.startSeconds+step.seconds)*1000);
        // Run completeness includes the reader. The sampler's own evidence is in the three numeric fields.
        return {...r,resources:stats,evidence:{complete:result!.continuousReaderComplete,samples:stats.samples,maxSampleGapMs:stats.maxSampleGapMs,samplingErrors:sampleErrorTimes.filter(t=>t>=startMs!+step.startSeconds*1000&&t<startMs!+(step.startSeconds+step.seconds)*1000).length}};
      });
      const last=stepsPlan.at(-1)!;
      const run:Run={scope,...cell,smoke,...(rehearsal?{rehearsal}:{}),steps,reader:{...result.runMetrics.reader,rate:2,seconds:last.startSeconds+last.seconds+11}};
      if(diagnosticCell && diagnosticConfig && cellStatus) {
        const problems=runProblems(run,{signin:diagnosticCell.workload==='signin',duration:diagnosticConfig.duration});
        cellStatus.status=problems.length?'invalid':'complete';
        diagnosticOutcome={...run,lanes:result.lanes,runMetrics:result.runMetrics,resources:resources(startMs,workloadEndAt??endAt),samples,validityProblems:problems};
      } else {
        const logs=dc('logs','--no-color','--timestamps','app');
        // Only this exact SQLx Display text is counted. Never infer from HTTP statuses.
        const events=logs.split('\n').filter(l=>/database operation failed: pool timed out while waiting for an open connection\s*$/.test(l)).map(l=>Date.parse(l.match(/\d{4}-\d\d-\d\dT\S+/)?.[0]??'')).filter(Number.isFinite);
        save(`${dir}/results.json`,{...run,timeoutNote,poolAcquireTimeouts:'NOT EVALUATED',
          observedPoolTimeoutLogEvents:{total:events.length,byStep:plan(smoke).map(s=>({rate:s.rate,count:events.filter(t=>t>=startMs!+s.startSeconds*1000&&t<startMs!+(s.startSeconds+s.seconds)*1000).length})),note:'emission time only; no request attribution; late/background failures and unlogged cancellation preclude total timeout counts'},
          lanes:result.lanes,runMetrics:result.runMetrics,resources:resources(startMs,Date.now()),samples,
          validity:steps.map(r=>{const reasons=validity(r);return {rate:r.rate,status:reasons.length?'INVALID':'VALID',reasons};})});
        runs.push(run);
      }
    } catch(error) {
      if(!cellStatus) throw error;
      cellStatus.status='failed';
      diagnosticError=interrupted?'Interrupted':`Failed during ${stage}`;
      failed=true;
      console.error(`${scope}: ${id} ${diagnosticError}`);
    } finally {
      if(timer)clearInterval(timer);await pending;
      let diagnosticReport:unknown;
      if(telemetry && diagnosticConfig && cellStatus) {
        const telemetrySummary=await telemetry.finish({app,db,generator:generatorName,stdout,stderr,launchAt,endAt,workloadEndAt,startAt:startMs,
          stepSeconds:diagnosticSettings.seconds,duration:diagnosticConfig.duration,probe:diagnosticConfig.probe!}).catch(() => ({
          appLogs:'not available' as const,stages:summarizeStages(cell.arm),failures:[{source:'Telemetry collection',reason:'Unexpected finalization error'}],
        }));
        cellStatus.telemetryFailures=telemetrySummary.failures.length;
        if(cellStatus.telemetryFailures) console.error(`${scope}: ${id} recorded ${cellStatus.telemetryFailures} telemetry issues`);
        diagnosticReport={...diagnosticTags,...stageCoverageMetadata,cell:diagnosticCell,commit:commits[cell.arm],status:cellStatus.status,
          timeoutNote:diagnosticTimeoutNotes[cell.arm],outcomes:diagnosticOutcome,error:diagnosticError,
          poolAcquireTimeouts:telemetrySummary.appLogs==='not available'?'not available':telemetrySummary.appLogs.poolAcquireTimeouts,
          telemetry:telemetrySummary};
      }
      if(generatorName){
        try{removeGenerator(docker,generatorName);generatorName=undefined;}
        catch{cleanupErrors.push(`${id}: Generator cleanup failed`);}
      }
      try{dc('down','--volumes','--remove-orphans');activeCompose=undefined;activeEnv=undefined;}catch{cleanupErrors.push(`${id}: Compose cleanup failed`);}
      rmSync(privateDir,{recursive:true,force:true});
      if(diagnosticReport) save(`${dir}/diagnostic-summary.json`,diagnosticReport);
    }
    saveSummary();
    if(cleanupErrors.length)throw new Error('Cleanup failed');
  }
} catch(error) {
  failed=true;
  // Child-process errors may contain seed SQL and credentials. Never serialize them.
  console.error(`${scope}: runner failed (${error instanceof Error&&error.message==='Interrupted'?'interrupted':'details suppressed'}); inspect completed external artifacts.`);
} finally {
  if(generatorName){try{removeGenerator(docker,generatorName);}catch{cleanupErrors.push('Final generator cleanup failed');}}
  if(activeCompose){try{command('docker',[...activeCompose,'down','--volumes','--remove-orphans'],undefined,activeEnv);}catch{cleanupErrors.push('Final Compose cleanup failed');}}
  for(const arm of ['B','A']) {try{const tag=`${project}-${arm.toLowerCase()}`;if(docker('image','ls','-q',tag))docker('image','rm',tag);}catch{cleanupErrors.push(`${arm}: image cleanup failed`);}}
  try{if(docker('image','ls','-q',k6Tag))docker('image','rm',k6Tag);}catch{cleanupErrors.push('Generator image cleanup failed');}
  rmSync(scratch,{recursive:true,force:true});
  const complete=!failed&&!interrupted&&!cleanupErrors.length&&(diagnostic?cells.every(cell=>cell.status!=='not started'):runs.length===sequence.length);
  // A rehearsal is clean only when it completed and every run passes every check except load generation, which is forecast (#196 decision b); never a verdict.
  saveSummary(complete,true);
  process.off('SIGINT',stop);process.off('SIGTERM',stop);
}
console.log(`${scope}: artifacts ${output}`);
process.exitCode=failed||interrupted||cleanupErrors.length||(rehearsal&&!rehearsalClean)?1:0;
