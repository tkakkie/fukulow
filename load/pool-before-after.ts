import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir, cpus, totalmem, platform, arch, release, hostname } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { outsideCheckout } from './proxy-target.ts';
import { bCommit, parseArgs, usage } from './pool-before-after-args.ts';
import { poolArtifacts, writeJson } from './pool-before-after-artifacts.ts';
import { assertGeneratorVuCap, generatorConfig, generatorMetadata } from './pool-before-after-config.ts';
import { aMixedDiagnosticScope, comparisonSequence, diagnosticACommit, diagnosticLabel, diagnosticNotes, diagnosticScope, diagnosticSequence, diagnosticTimeoutNotes,
  diagnosticWorkloadLabel, serverStageAMixedSequence, serverStageSequence, validateDiagnosticMatrix } from './pool-before-after-diagnostic-plan.ts';
import { stageCoverageMetadata, summarizeStages } from './pool-before-after-diagnostic-coverage.ts';
import { checkStageArchives, extractStageArchive, poolRepositoryRoot, stagePatches } from './pool-before-after-stage-patches.ts';
import { aMixedStageGaps, stageCellInvalidation, stageTelemetryNotes, unmeasuredStages, type DiagnosticCellStatus } from './pool-before-after-stage-telemetry.ts';
import { diagnosticTelemetry } from './pool-before-after-diagnostic-telemetry.ts';
import type { refusalSummary } from './pool-before-after-diagnostic-logs.ts';
import type { RefusalsPerSecond } from './pool-before-after-refusal-metrics.ts';
import { openPsql } from './pool-before-after-diagnostic-sampler.ts';
import { gatedGeneratorCommand, generatorPlacementEnd, generatorShortfall, placementGate, removeWorkloadContainer, saveGeneratorExit } from './pool-before-after-generator.ts';
import { diagnosticContainerOptions, diagnosticPlacement, hostPlacement, placementProblems, PlacementError, verifyHostTopology } from './pool-before-after-diagnostic-placement.ts';
import { appendCountsProblem, appendCountsQuery, condition, minimumRows, planQuery, planReasons, seedMaintenance, statsQuery, statsReasons } from './pool-before-after-analyze.ts';
import { modePlan } from './pool-before-after-mode.ts';
import { finishRehearsal } from './pool-before-after-rehearsal.ts';
import { settings, scope as formalScope, timeoutNote, runProblems, validity, type Run, type Arm, type Counts } from './pool-before-after-summary.ts';
import { assertDockerHeadroom } from './harness-core/host.ts';
import { cellName } from './pool-before-after-fixed-limits.ts';
import { fixedPlacement, requireFixedHost } from './pool-before-after-fixed-placement.ts';
import type { FixedMetrics } from './pool-before-after-whole-request.ts';
import type { NativeSessionResponse, SetupRequest, Channel, CreateChannelRequest } from '../web/src/api-schema.d.ts';
const exec=promisify(execFile);
const args=process.argv.slice(2);
if(args.includes('--help')) {
  console.log(`${formalScope}\n${usage}\n--a-commit requires exactly 40 lowercase hexadecimal characters and must resolve to a commit other than B (956f91e).\nFull: 12 fresh runs, sends and mixed; three B/A, A/B, B/A pairs per scenario.\nFixed limits (Ubuntu): three repetitions of both full A scenarios; use the same A and harness commits as the Mac comparison.\nSmoke: B only, sends only, 50/s for 10 s; never comparison evidence.\nMac --rehearsal: the full plan with one B/A pair per scenario.\nUbuntu --fixed-limits --rehearsal: the full plan with one A run per scenario. Both rehearsals write rehearsal-checks.json and are never evidence.\nDiagnostic (Linux only): four first-step cells by default or 12 with --matrix comparison, one attempt per fresh stack. ${diagnosticLabel}. A must be ${diagnosticACommit}.`);
  process.exit(0);
}
const cli=parseArgs(args);
const aMixed=!!cli.serverStagesAMixed;
const matrix=aMixed?'server-stages-a-mixed':cli.serverStages?'server-stages':cli.comparison?'comparison':'original';
const diagnosticCells=aMixed?serverStageAMixedSequence:cli.serverStages?serverStageSequence:cli.comparison?comparisonSequence:diagnosticSequence;
const selectedStagePatches=aMixed?{A:stagePatches.A}:stagePatches;
const checkStageHooks=cli.mode==='check'&&!!cli.serverStages;
const hooked=(cell: {stageHooks?:boolean} | undefined)=>(!!cli.stageHooks || checkStageHooks) && cell?.stageHooks!==false;
const batchNotes=matrix!=='original'?{attemptsPerCell:diagnosticNotes.attemptsPerCell,automaticRerun:diagnosticNotes.automaticRerun}:diagnosticNotes;
const expectedPlacement=cli.mode==='diagnostic'||cli.mode==='check'?diagnosticPlacement(cli.cpuSets,cli.legacyPlacement):undefined;
const diagnosticPlans=new Map((expectedPlacement?diagnosticCells:[]).map(cell=>[cell.id,generatorConfig(false,cell.scenario==='mixed',cell.workload)]));
for(const [id,config] of diagnosticPlans) {
  assertGeneratorVuCap(config.scenarios,id);
  if(config.scenarios.step_1_reads && (config.scenarios.step_1_send.maxVUs!==1414||config.scenarios.step_1_reads.maxVUs!==2827)) {
    throw new Error(`Mixed send and Channel-list VU ceilings changed in ${id}`);
  }
}
const timeBudget=expectedPlacement?validateDiagnosticMatrix(diagnosticCells,[...diagnosticPlans.values()].map(config=>config.duration),matrix):undefined;
if(cli.mode==='check') {
  if(checkStageHooks) checkStageArchives();
  console.log(JSON.stringify({scope:diagnosticScope,label:diagnosticLabel,placement:expectedPlacement,timeBudget,
    ...(checkStageHooks?{matrix,stagePatches,stageTelemetryNotes}:{}),
    cells:diagnosticCells.map(cell=>({...cell,...(checkStageHooks?{stageHooks:hooked(cell)}:{}),generator:diagnosticPlans.get(cell.id)}))},null,2));
  process.exit(0);
}
const {out,mode,aCommit}=cli;
const {smoke,diagnostic,batchSpec,cells:sequence,arms:buildArms,recordFixedMetrics,placement:runPlacement,
  fixedPlacement:fixedPlan,steps:stepsPlan,k6Dockerfile,k6BuildContext}=modePlan(mode,diagnosticCells,expectedPlacement);
const distribution=fixedPlan?await requireFixedHost(platform()):undefined;
if(diagnostic && platform()!=='linux') throw new Error('--diagnostic requires a Linux host with local Docker for /proc and cgroup v2 telemetry.');
if(diagnostic && aCommit!==diagnosticACommit) throw new Error(`--diagnostic requires --a-commit ${diagnosticACommit}`);
// Repository-relative build inputs, bind mounts, and checkout checks use the same root.
process.chdir(poolRepositoryRoot);
const scope=aMixed?aMixedDiagnosticScope:diagnostic?diagnosticScope:batchSpec?.scope??formalScope;
const output=outsideCheckout(out);
if(existsSync(output)) throw new Error('Output directory already exists');
if(process.version!=='v26.13.1') throw new Error('Use Node 26.13.1');
const rehearsal=!!batchSpec?.marks;
if(rehearsal && platform()!==batchSpec?.platform) throw new Error(`${mode} requires ${batchSpec?.platform}, the host of the run it rehearses`);
const generatorPlan=generatorMetadata(smoke);
if(!diagnostic) {
  assertGeneratorVuCap(generatorPlan.send,'send');
  if(!smoke) assertGeneratorVuCap(generatorPlan.mixed,'mixed');
}
const diagnosticSettings={...settings,rates:[settings.rates[0]],drainSeconds:settings.timeoutSeconds+1};
const diagnosticTags={scope,label:diagnosticLabel,evidence:false,harnessCondition:condition};
const command=(file:string,args:string[],input?:string,env=process.env)=>execFileSync(file,args,{input,env,encoding:'utf8',maxBuffer:64*1024*1024,stdio:['pipe','pipe','pipe']}).trim();
const B=buildArms.includes('B')?command('git',['rev-parse','--verify',`${bCommit}^{commit}`]):undefined;
let A:string|undefined;
if(aCommit!==undefined) {
  try {
    A=command('git',['rev-parse','--verify',`${aCommit}^{commit}`]);
  } catch(error) {
    throw new Error(`--a-commit ${aCommit} does not resolve to a commit.`,{cause:error});
  }
  if(A!==aCommit) throw new Error(`--a-commit ${aCommit} is not a commit object (it resolves to ${A}).`);
  if(A===bCommit) throw new Error('--a-commit must differ from B (956f91e).');
}
const commits={B,A};
mkdirSync(output,{recursive:true});
const scratch=mkdtempSync(`${tmpdir()}/pool196-`);
const project=`pool196-${Date.now()}-${randomUUID().slice(0,8)}`;
const artifacts=poolArtifacts(batchSpec);
const {tag:evidenceBatch,save}=artifacts;
const k6Tag=`${project}-k6`;
const docker=(...args:string[])=>command('docker',args);
const images:Partial<Record<Arm,string>>={};
const hookedImages:Partial<Record<Arm,string>>={};
const buildTags:string[]=[];
const sourceName=(arm:Arm,stageHooks:boolean)=>stageHooks?`${arm}-stage` : arm;
const buildTag=(arm:Arm,stageHooks:boolean)=>stageHooks
  ? `${project}-${arm.toLowerCase()}-stage-${stagePatches[arm].sha256.slice(0,12)}` : `${project}-${arm.toLowerCase()}`;
const runs:Run[]=[];
const cells=diagnosticCells.map(cell=>({id:cell.id,arm:cell.arm,description:cell.description,
  ...(cli.stageHooks?{stageHooks:hooked(cell)}:{}),
  status:'not started' as DiagnosticCellStatus,
  telemetryFailures:0,reason:undefined as string|undefined,refusals:undefined as ReturnType<typeof refusalSummary>|undefined}));
const cleanupErrors:string[]=[];
let activeCompose:string[]|undefined;
let activeEnv:NodeJS.ProcessEnv|undefined;
let generator:ChildProcess|undefined;
let generatorName:string|undefined;
let activeSampler:{name:string;connection:ReturnType<typeof openPsql>}|undefined;
async function removeSampler() {
  if(!activeSampler)return;
  const {name,connection}=activeSampler;
  try { await connection.close(); }
  finally {
    removeWorkloadContainer(docker,name);
    activeSampler=undefined;
  }
}
let interrupted=false;
const stop=()=>{interrupted=true;generator?.kill('SIGTERM'); if(generatorName) {try{docker('kill',generatorName);}catch{/* finally cleans up */}}};
process.on('SIGINT',stop);process.on('SIGTERM',stop);
const check=()=>{if(interrupted)throw new Error('Interrupted');};
const saveSummary=(complete=false, final=false)=> {
  if(diagnostic) {
    save(`${output}/summary.json`,{...diagnosticTags,commits,...batchNotes,placement:expectedPlacement,
      matrix,...(cli.stageHooks?{stagePatches:selectedStagePatches}:{}),cells,cleanupErrors,complete,setupFailure});
    return;
  }
  const report=artifacts.summary(scope,smoke,runs,cleanupErrors,complete,final);
  if(final&&batchSpec?.marks) rehearsalClean=finishRehearsal(output,batchSpec,report,save);
  else save(`${output}/summary.json`,report);
};
let failed=false;
let setupFailure:string|undefined;
let rehearsalClean=false;
// Docker Desktop volumes live in its VM; probe that disk before building (load/harness-core/README.md).
const postgresImage=/image: (postgres:\S+)/.exec(readFileSync('load/compose.yml','utf8'))?.[1];
if(!postgresImage) throw new Error('No Postgres image in load/compose.yml');
try {
  if(runPlacement) {
    await verifyHostTopology();
    const host=await hostPlacement();
    const problems=placementProblems(runPlacement,host,{});
    if(problems.length) throw new PlacementError(problems.join('; '));
    if(docker('info','--format','{{.CgroupDriver}} {{.CgroupVersion}}')!=='systemd 2') {
      throw new PlacementError(`${fixedPlan?'Fixed-limits':'Diagnostic'} placement requires the systemd cgroup v2 driver`);
    }
  }
  // Compose pulls this pinned image anyway; make it present first so the probe (--pull never) works on a cold cache.
  try { docker('image','inspect',postgresImage); } catch { docker('pull',postgresImage); }
  const psqlClientImageId=diagnostic?docker('image','inspect','--format','{{.Id}}',postgresImage):undefined;
  const headroom=assertDockerHeadroom(postgresImage,(smoke?5:20)*1024**3);
  const harnessFiles=['load/pool-before-after.ts','load/pool-before-after-args.ts','load/pool-before-after-load.ts','load/pool-before-after-config.ts','load/pool-before-after-summary.ts','load/pool-before-after-analyze.ts','load/throughput-summary.ts','load/seed.ts','load/compose.yml','deploy/init-db-roles.sh','deploy/db-roles.sql','deploy/db-role-settings.sql','deploy/db-grants.sql'];
  harnessFiles.push('load/pool-before-after-generator.ts',k6Dockerfile,'load/move/k6-exact-arrivals.patch');
  if(recordFixedMetrics) harnessFiles.push('load/pool-before-after-reader-drops.patch',...['whole-request','fixed-limits','fixed-placement','diagnostic-linux','diagnostic-counters',
    'diagnostic-placement','verdict','evidence','mode','artifacts'].map(part=>`load/pool-before-after-${part}.ts`),
    'load/harness-core/cpusets.ts','load/harness-core/frequency-layout.ts');
  if(rehearsal) harnessFiles.push('load/pool-before-after-rehearsal.ts');
  if(diagnostic) harnessFiles.push('load/harness-core/cpusets.ts','load/harness-core/frequency-layout.ts',
    ...['plan','telemetry','linux','logs','pg','sampler','counters','coverage','placement'].map(part=>`load/pool-before-after-diagnostic-${part}.ts`));
  if(aMixed) harnessFiles.push('load/pool-before-after-refusal-metrics.ts');
  if(cli.stageHooks) harnessFiles.push('load/pool-before-after-stage-patches.ts','load/pool-before-after-stage-telemetry.ts',
    ...Object.values(selectedStagePatches).map(patch=>patch.path));
  const design=diagnostic?{...diagnosticTags,...batchNotes,...(cli.stageHooks?{stageTelemetryNotes}:stageCoverageMetadata),commits,aCommit:{given:aCommit,source:'--a-commit'},
    settings:diagnosticSettings,scenarios:cli.stageHooks?diagnosticCells.map(cell=>({...cell,stageHooks:hooked(cell)})):diagnosticCells,
    ...(cli.stageHooks?{stagePatches:selectedStagePatches,stageTelemetryNotes}:{}),...(aMixed?{aMixedStageGaps}:{}),
    poolTimeouts:aMixed?{A:diagnosticTimeoutNotes.A}:diagnosticTimeoutNotes,placement:expectedPlacement,timeBudget,psqlClientImageId,
    generator:{budgetMiB:generatorPlan.budgetMiB,vuCap:generatorPlan.vuCap,socketOptions:generatorPlan.socketOptions,memoryOptions:generatorPlan.memoryOptions,
      cells:Object.fromEntries(diagnosticPlans)},
    sampling:'One-second Unix ms samples. The persistent psql sampler reads PostgreSQL activity each tick and shared counters every tenth tick.',
    poolStats:`A emits v3 stats per pool. ${aMixed?'':'B emits no pool_stats. '}Stage readouts add no validity criteria.`,
  }:{scope,harnessCondition:condition,timeoutNote,commits,...(aCommit===undefined?{}:{aCommit:{given:aCommit,source:'--a-commit'}}),settings,smoke,rehearsal,scenarios:{send:'sends only',mixed:'sends + 500 Channel-list reads/s + 20 correct sign-ins/s'},
    memberArithmetic:'4000 Members; max 2000 sends/s / 4000 = 0.5 sends/s/Member; round robin returns every 2 s; default bucket burst 10, refill 1/s unchanged.',
    poolTimeouts:'Both: SQLx PoolTimedOut -> ApiError::from -> HTTP 500, ErrorBody.error="internal error"; stderr database operation failed: pool timed out while waiting for an open connection. Logs have no request ID, include background/late failures: per-request counts NOT EVALUATED. No server patches.',
    workload:'THROUGHPUT_SCENARIO=many equivalent: 200 public Channels, index % 200; Member index % 4000; no subscribers. Open arrival k6, each send step 60 s, 11 s drains; reader 2/s continuous including drains. Success latency includes drain, successful requests only.',
    generator:generatorPlan,
    sampling:'1 s /proc/1/stat CPU ticks (100 Hz, 100%=one core), /proc/1/status RSS; pg_stat_activity app-role client connections including idle and active separately; sampler excluded. Gaps >2.5 s or sampling errors invalidate.'};
  save(`${output}/metadata.json`,{...design,
    ...(evidenceBatch?{fixedLimits:evidenceBatch}:{}),...(fixedPlan?{distribution,placement:fixedPlan}:{}),
    node:process.version,machine:{platform:platform(),arch:arch(),release:release(),hostname:hostname(),cpus:cpus(),memory:totalmem()},
    dockerHeadroom:headroom,
    ...(diagnostic?{}:{docker:JSON.parse(docker('info','--format','{"version":{{json .ServerVersion}},"cpus":{{json .NCPU}},"memory":{{json .MemTotal}}}'))}),
    harnessCommit:command('git',['rev-parse','HEAD']),dirty:command('git',['status','--porcelain']),
    harnessHashes:Object.fromEntries(harnessFiles.map(p=>[p,createHash('sha256').update(readFileSync(p)).digest('hex')]))});
  writeFileSync(`${output}/harness.patch`,command('git',['diff','HEAD']));
  for(const arm of buildArms) {
    const variants=cli.stageHooks ? [...new Set(diagnosticCells.filter(cell=>cell.arm===arm).map(hooked))] : [false];
    for(const stageHooks of variants) {
      check();
      const commit=commits[arm];
      if(!commit) throw new Error(`Missing commit for arm ${arm}`);
      const name=sourceName(arm,stageHooks);
      const source=`${scratch}/${name}`;
      const archive=`${scratch}/${name}.tar`;
      mkdirSync(source);
      if(stageHooks) {
        try { extractStageArchive(arm,commit,archive,source); }
        catch { throw new PlacementError(`Pinned stage patch verification or archive apply failed for arm ${arm}`); }
      } else {
        command('git',['archive','--format=tar',`--output=${archive}`,commit]);
        command('tar',['-xf',archive,'-C',source]);
      }
      const tag=buildTag(arm,stageHooks);
      buildTags.push(tag);
      const labels=['--label',`org.opencontainers.image.revision=${commit}`,
        ...(stageHooks?['--label',`io.fukulow.load.stage-hooks=${stagePatches[arm].sha256}`]:[])];
      console.log(`${scope}: building ${name} ${commit}`);
      try {
        const log=await exec('docker',['build',...labels,'-t',tag,source],{maxBuffer:64*1024*1024});
        writeFileSync(`${output}/build-${name}.log`,log.stdout+log.stderr);
      } catch(error) {
        const log=error as {stdout?:string;stderr?:string};
        writeFileSync(`${output}/build-${name}.log`,(log.stdout??'')+(log.stderr??''));
        throw new Error('Image build failed');
      }
      const id=docker('image','inspect','--format','{{.Id}}',tag);
      if(cli.stageHooks) {
        const labels=JSON.parse(docker('image','inspect','--format','{{json .Config.Labels}}',id));
        if(labels?.['io.fukulow.load.stage-hooks']!==(stageHooks?stagePatches[arm].sha256:undefined)) {
          throw new PlacementError(`Stage hook image label mismatch for arm ${arm}`);
        }
      }
      (stageHooks?hookedImages:images)[arm]=id;
    }
  }
  check();
  const k6Base=command('make',['-s','load-image']);
  // Stock k6 can dispatch ticks beyond the duration when the deadline fires late.
  // Reuse the checked-in executor patch so overrun is prevented before issuing HTTP.
  try {
    const log=await exec('docker',['buildx','build','--load','--tag',k6Tag,'--build-arg',`K6_IMAGE=${k6Base}`,
      '-f',k6Dockerfile,k6BuildContext],{maxBuffer:16*1024*1024});
    writeFileSync(`${output}/build-k6.log`,log.stdout+log.stderr);
  } catch(error) {
    const log=error as {stdout?:string;stderr?:string};
    writeFileSync(`${output}/build-k6.log`,(log.stdout??'')+(log.stderr??''));
    throw new Error('Generator image build failed');
  }
  const k6Id=docker('image','inspect','--format','{{.Id}}',k6Tag);
  save(`${output}/images.json`,{...(diagnostic?diagnosticTags:{scope}),commits,images,
    ...(cli.stageHooks?{hookedImages,stagePatches:selectedStagePatches,hookedTags:Object.fromEntries(
      (Object.keys(hookedImages) as Arm[]).map(arm=>[arm,buildTag(arm,true)]))}:{}),k6:k6Tag,k6Base,k6Id});
  for(const cell of sequence) {
    check();
    const diagnosticCell='id' in cell?cell:undefined;
    const stageHooks=hooked(diagnosticCell);
    const stageControl=diagnosticCell?.stageHooks===false;
    const stageBuild=stageControl?false:stageHooks?commits[cell.arm]:undefined;
    const image=(stageHooks?hookedImages:images)[cell.arm];
    if(!image) throw new Error(`Missing image for ${cell.arm}`);
    const id=diagnosticCell?.id??cellName(cell);
    const runId=recordFixedMetrics?randomUUID():undefined;
    const cellStatus=cells.find(row=>row.id===id);
    const diagnosticConfig=diagnosticPlans.get(id);
    const dir=`${output}/${id}`;mkdirSync(dir);
    const privateDir=`${scratch}/${id}`;mkdirSync(privateDir,{mode:0o700});
    const env:NodeJS.ProcessEnv={PATH:process.env.PATH,HOME:process.env.HOME,DOCKER_HOST:process.env.DOCKER_HOST,DOCKER_CONTEXT:process.env.DOCKER_CONTEXT,
      LOAD_PROJECT:`${project}-${id.toLowerCase()}`,LOAD_PORT:'18196',LOAD_DB_PASSWORD:randomUUID(),LOAD_APP_PASSWORD:randomUUID(),
      LOAD_SETUP_TOKEN:randomUUID(),LOAD_APP_IMAGE:image,LOAD_SERVER_SOURCE:`${scratch}/${sourceName(cell.arm,stageHooks)}`,LOAD_SEND_BURST:'10',LOAD_SEND_REFILL_PER_SECOND:'1'};
    const override=`${privateDir}/compose.json`;
    const appPlacement=diagnosticContainerOptions(runPlacement,'app');
    const dbPlacement=diagnosticContainerOptions(runPlacement,'db');
    const labels=runPlacement?{labels:[diagnosticWorkloadLabel]}:{};
    writeJson(override,{services:{app:{...appPlacement,...labels,environment:{FUKULOW_CLIENT_IP_HEADER:'x-load-client-ip',FUKULOW_TRUSTED_PROXIES:'0.0.0.0/0,::/0',
      ...diagnosticCell?.appEnvironment},
      // Diagnostic cells read pool_stats from docker logs; keep A's per-request lines from rotating them out.
      ...(diagnosticCell?{logging:{driver:'json-file',options:{'max-size':'100m','max-file':'3'}}}:{})},
      ...(runPlacement?{migrate:{...dbPlacement,...labels},db:{...dbPlacement,...labels,
        ...(diagnosticCell?{ports:[{host_ip:'127.0.0.1',target:5432,protocol:'tcp'}]}:{})}}:{})}});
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
    let result:(Omit<Run,'pair'|'arm'|'scenario'|'smoke'|'reader'> & {lanes:unknown[];continuousReaderComplete:boolean;
      runMetrics:Record<string,Counts>;refusalsPerSecond?:RefusalsPerSecond;fixedMetrics?:FixedMetrics})|undefined;
    const telemetry=diagnosticCell&&expectedPlacement?diagnosticTelemetry(
      dir,cell.arm,env,expectedPlacement,stageBuild,aMixed):undefined;
    const placement=fixedPlan?fixedPlacement(dir,fixedPlan,async (...args) =>
      (await exec('docker',args,{env,timeout:5000})).stdout.trim(),save):undefined;
    let app:string|undefined,db:string|undefined,launchAt:number|undefined,endAt:number|undefined,workloadEndAt:number|undefined;
    let stdout='',stderr='';
    let stage='stack startup';
    let diagnosticOutcome:unknown;
    let diagnosticError:string|undefined;
    let earlyStop:ReturnType<ReturnType<typeof generatorShortfall>>;
    let stopGenerator:Promise<void>|undefined;
    let fixedEnd:Promise<unknown>|undefined;
    let placementFailed=false;
    try {
      if(cellStatus) cellStatus.status='failed';
      console.log(`${scope}: starting ${id}`);
      dc('up','-d','--no-build','--wait');check();
      const appId=app=dc('ps','-q','app'),dbId=db=dc('ps','-q','db');
      if(cli.stageHooks && docker('inspect','--format','{{.Image}}',appId)!==image) {
        throw new PlacementError('App container image differs from the selected stage-hook variant');
      }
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
        sql(seedMaintenance);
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
      writeJson(`${privateDir}/data.json`,{organization,otherOrganization,reader:reader.token,password});
      writeJson(`${privateDir}/channels.json`,channels);
      writeJson(`${privateDir}/tokens.json`,tokens);
      save(`${dir}/metadata.json`,{...(diagnosticCell?{...diagnosticTags,...batchNotes,settings:{...diagnosticSettings,
        readRate:cell.scenario==='mixed'?settings.readRate:0,signinRate:diagnosticCell.workload==='signin'?settings.signinRate:0},
        timeoutNote:diagnosticTimeoutNotes[cell.arm],
        generator:diagnosticConfig}:{scope,settings,smoke,rehearsal}),harnessCondition:condition,...cell,commit:commits[cell.arm],
        ...(cli.stageHooks?{stageHooks,stagePatch:stageHooks?stagePatches[cell.arm]:undefined}:{}),
        appImage:docker('inspect','--format','{{.Image}}',appId),dbImage:docker('inspect','--format','{{.Image}}',dbId),
        dbSettings:sql("SELECT name||'='||setting FROM pg_settings WHERE name IN ('max_connections','shared_buffers','statement_timeout','lock_timeout') ORDER BY name"),
        roleSettings:sql("SELECT rolname,rolconfig FROM pg_roles WHERE rolname IN ('fukulow','fukulow_app')"),started:new Date().toISOString()});
      if(telemetry && expectedPlacement) {
        stage='PostgreSQL sampler setup';
        const port=Number(/^127\.0\.0\.1:(\d+)$/.exec(dc('port','db','5432'))?.[1]);
        if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Missing loopback PostgreSQL sampler port');
        let statementsEnabled=false;
        try { sql('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');statementsEnabled=true; } catch { /* recorded as unavailable */ }
        const name=`${env.LOAD_PROJECT}-psql`;
        const connection=openPsql({name,image:postgresImage,housekeeping:expectedPlacement.housekeeping,port},env);
        activeSampler={name,connection};
        await telemetry.preparePostgres(name,connection,statementsEnabled);
      }
      stage='generator launch or execution';
      check();
      const checkAppendCounts=()=> {
        stage='message_append_counts statistics before load';
        // Older archived app commits can lack the table, including the pinned B arm.
        const expected=existsSync(`${env.LOAD_SERVER_SOURCE}/server/migrations/202611221100_unread_counts.sql`);
        let state:unknown;
        try { state=JSON.parse(sql(appendCountsQuery)); }
        catch { /* A failed read is recorded as missing statistics. */ }
        const problem=appendCountsProblem(state,expected);
        save(`${dir}/seed-counts-before-load.json`,{condition,fixedLimits:evidenceBatch,cell:id,expected,state,problem});
        if(problem) throw new Error(problem);
        stage='generator launch or execution';
      };
      let tick=0;
      let sampledFrom=0;
      const sample=()=> {
        const at=Date.now();
        if(launchAt!==undefined && generatorName) telemetry?.sample(at,appId,dbId,generatorName);
        const store=(stat:string,status:string,connections:number,active:number)=> {
          const fields=stat.slice(stat.indexOf(')')+2).split(/\s+/);
          const cpuTicks=Number(fields[11])+Number(fields[12]);
          const rssKiB=Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1]);
          if(![cpuTicks,rssKiB,connections,active].every(Number.isFinite))throw new Error('Invalid sample');
          const previous=samples.at(-1);
          samples.push({at,cpuTicks,rssKiB,connections,active,cpuPercent:previous?(cpuTicks-previous.cpuTicks)*1000/(at-previous.at):null});
        };
        if(telemetry) {
          const pendingAppSample=pending!==undefined;
          const reachedTick=Math.floor((performance.now()-sampledFrom)/1000);
          for(;tick<reachedTick;tick++)telemetry.missPostgres(at,tick,launchAt!+1000*tick);
          const pg=telemetry.samplePostgres(at,tick,launchAt!+1000*tick);
          tick++;
          if(pendingAppSample) return;
          const pid=telemetry.appPid();
          pending=pg.then(async result => {
            if(result.status==='pending')return; // A pending tick still widens the resource gap, as before.
            if(result.status!=='sample')throw new Error('Invalid PostgreSQL sample');
            const row=result.sample;
            const [stat,status]=await Promise.all([readFile(`/proc/${pid}/stat`,'utf8'),readFile(`/proc/${pid}/status`,'utf8')]);
            store(stat,status,Object.values(row.state).reduce((sum,count)=>sum+count,0),row.state.active??0);
          }).catch(()=>{sampleErrorTimes.push(at);}).finally(()=>{pending=undefined;});
          return;
        }
        if(pending) return;
        pending=Promise.all([
          exec('docker',['exec',appId,'cat','/proc/1/stat','/proc/1/status'],{env}),
          exec('docker',['exec',dbId,'psql','-X','-U','fukulow','-d','fukulow','-Atc',"SELECT count(*),count(*) FILTER (WHERE state='active') FROM pg_stat_activity WHERE datname=current_database() AND usename='fukulow_app' AND backend_type='client backend' AND pid<>pg_backend_pid()"],{env}),
        ]).then(([proc,pg])=> {
          const [connections,active]=pg.stdout.trim().split('|').map(Number);
          store(proc.stdout,proc.stdout,connections,active);
        }).catch(()=>{sampleErrorTimes.push(at);}).finally(()=>{pending=undefined;});
      };
      generatorName=`${project}-generator`;
      if(!runPlacement) { checkAppendCounts();sample();timer=setInterval(sample,1000);launchAt=Date.now(); }
      const {cpuset,cgroup_parent}=diagnosticContainerOptions(runPlacement,'generator');
      const generatorPlacement=[...(cpuset?['--cpuset-cpus',cpuset]:[]),...(cgroup_parent?['--cgroup-parent',cgroup_parent]:[])];
      // Run as the host user: the 0700 fixture dir is unreadable to k6's default uid on Linux (#519).
      generator=spawn('docker',['run','--name',generatorName,'--network',`${env.LOAD_PROJECT}_default`,...generatorPlan.socketOptions,
        ...generatorPlan.memoryOptions,'--user',`${process.getuid!()}:${process.getgid!()}`,
        '-v',`${resolve('.') }:/work:ro`,'-v',`${privateDir}:/fixture:ro`,'-w','/work',
        '-e','BASE_URL=http://app:8080','-e',`POOL_SMOKE=${smoke?'1':'0'}`,'-e',`POOL_SCENARIO=${cell.scenario}`,
        ...(runId?['-e',`POOL_EVIDENCE_ID=${runId}`]:[]),...(fixedPlan?['-e','POOL_FIXED_PLACEMENT=1']:[]),
        ...(aMixed?['-e','POOL_A_MIXED=1']:[]),
        ...(diagnosticCell?['-e',`POOL_DIAGNOSTIC=${diagnosticCell.workload}`]:[]),
        ...(runPlacement?['--label',diagnosticWorkloadLabel,...generatorPlacement,...placementGate]:[]),
        k6Id,...(runPlacement?gatedGeneratorCommand:['run','load/pool-before-after-load.ts'])],{env,stdio:['ignore','pipe','pipe']});
      const exited=new Promise<number|null>(done=>{
        generator!.on('error',()=>done(null));generator!.on('close',done);
      });
      const detectShortfall=generatorShortfall(diagnosticConfig?.lanes.map(lane=>diagnosticConfig.scenarios[lane.name].maxVUs)??[]);
      const detectPlacementEnd=generatorPlacementEnd();
      // POOL_RESULT is parsed from stdout alone so stderr chunks can never split it.
      generator.stdout!.on('data',(chunk:Buffer)=>{stdout+=chunk.toString();});
      generator.stderr!.on('data',(chunk:Buffer)=>{
        const output=chunk.toString();
        stderr+=output;
        if(placement && !fixedEnd && detectPlacementEnd(output)) {
          fixedEnd=placement.verifyEnd(appId,dbId,generatorName!).then(()=>undefined,(error:unknown)=>error);
        }
        if(!telemetry || workloadEndAt!==undefined) return;
        const shortfall=detectShortfall(output);
        if(shortfall || detectPlacementEnd(output)) {
          workloadEndAt=Date.now();
          clearInterval(timer);timer=undefined;
          const endPlacement=telemetry.captureEndPlacement(appId,dbId,generatorName);
          if(shortfall) {
            earlyStop=shortfall;
            const name=generatorName!;
            stopGenerator=endPlacement.then(async () => {
              try { await exec('docker',['kill','--signal','KILL',name],{env,timeout:5000}); }
              catch { generator?.kill('SIGTERM'); }
            });
          }
        }
      });
      if(telemetry||placement) {
        stage='generator placement before load';
        if(telemetry) await telemetry.verifyGenerator(appId,dbId,generatorName,check);
        else await placement!.verifyStart(appId,dbId,generatorName,check);
        check();
        checkAppendCounts();
        launchAt=Date.now();
        sampledFrom=performance.now();
        sample();timer=setInterval(sample,1000);
        writeFileSync(`${privateDir}/placement-ready`,'');
      }
      const code=await exited;await stopGenerator;
      endAt=Date.now();
      saveGeneratorExit(dir,docker,generatorName,code,save);
      clearInterval(timer);timer=undefined;await pending;
      writeFileSync(`${dir}/generator.log`,stderr);writeFileSync(`${dir}/generator.stdout.log`,stdout);
      const starts=[...(stderr+'\n'+stdout).matchAll(/POOL_START (\d+)/g)];
      if(recordFixedMetrics && starts.length!==1) throw new Error('Missing or duplicate generator start');
      startMs=starts.length?Number(starts[0][1]):undefined;
      if(earlyStop && cellStatus) {
        cellStatus.status='setup-invalid';
        cellStatus.reason=earlyStop.reason;
        diagnosticOutcome={earlyStop,samples};
        continue;
      }
      if(code!==0)throw new Error('Generator failed');
      if(placement) {
        if(!fixedEnd) throw new PlacementError('Missing end placement readback');
        const placementError=await fixedEnd;
        if(placementError!==undefined) throw placementError;
      }
      stage='generator outcome parsing';
      const lines=stdout.split('\n').filter(l=>l.startsWith('POOL_RESULT '));
      if(recordFixedMetrics && lines.length!==1) throw new Error('Missing or duplicate generator summary');
      const [line]=lines;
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
      const run:Run=artifacts.mark({scope,...cell,smoke,steps,reader:{...result.runMetrics.reader,rate:2,seconds:last.startSeconds+last.seconds+11}});
      if(diagnosticCell && diagnosticConfig && cellStatus) {
        const problems=runProblems(run,{signin:diagnosticCell.workload==='signin',duration:diagnosticConfig.duration});
        cellStatus.status=problems.length?'invalid':'complete';
        diagnosticOutcome={...run,lanes:result.lanes,runMetrics:result.runMetrics,resources:resources(startMs,workloadEndAt??endAt),samples,validityProblems:problems};
      } else {
        const logs=dc('logs','--no-color','--timestamps','app');
        // Only this exact SQLx Display text is counted. Never infer from HTTP statuses.
        const events=logs.split('\n').filter(l=>/database operation failed: pool timed out while waiting for an open connection\s*$/.test(l)).map(l=>Date.parse(l.match(/\d{4}-\d\d-\d\dT\S+/)?.[0]??'')).filter(Number.isFinite);
        save(`${dir}/results.json`,{...run,timeoutNote,poolAcquireTimeouts:'NOT EVALUATED',
          observedPoolTimeoutLogEvents:{total:events.length,byStep:stepsPlan.map(s=>({rate:s.rate,count:events.filter(t=>t>=startMs!+s.startSeconds*1000&&t<startMs!+(s.startSeconds+s.seconds)*1000).length})),note:'emission time only; no request attribution; late/background failures and unlogged cancellation preclude total timeout counts'},
          lanes:result.lanes,runMetrics:result.runMetrics,resources:resources(startMs,Date.now()),samples,
          validity:steps.map(r=>{const reasons=validity(r);return {rate:r.rate,status:reasons.length?'INVALID':'VALID',reasons};})});
        if(evidenceBatch) {
          if(result.scope!==scope || !result.fixedMetrics || result.fixedMetrics.runId!==runId) {
            throw new Error('Missing or mismatched fixed-limit metrics');
          }
          artifacts.saveMetrics(`${dir}/fixed-metrics.json`,id,commits[cell.arm],result.fixedMetrics);
        }
        runs.push(run);
      }
    } catch(error) {
      if(!cellStatus) throw error;
      placementFailed=error instanceof PlacementError;
      cellStatus.status=placementFailed||stage==='message_append_counts statistics before load'?'setup-failure':'failed';
      diagnosticError=interrupted?'Interrupted':error instanceof PlacementError?error.message:`Failed during ${stage}`;
      cellStatus.reason=diagnosticError;
      failed=true;
      console.error(`${scope}: ${id} ${diagnosticError}`);
    } finally {
      if(timer)clearInterval(timer);await pending;
      let diagnosticReport:object|undefined;
      if(telemetry && diagnosticConfig && cellStatus) {
        const telemetrySummary=await telemetry.finish({app,db,generator:generatorName,stdout,stderr,launchAt,endAt,workloadEndAt,startAt:startMs,
          refusalsPerSecond:result?.refusalsPerSecond,
          stepSeconds:diagnosticSettings.seconds,duration:diagnosticConfig.duration,probe:diagnosticConfig.probe!,earlyStop:!!earlyStop}).catch(() => ({
          appLogs:'not available' as const,stages:stageHooks?unmeasuredStages(cell.arm):summarizeStages(cell.arm),
          ...(stageBuild!==undefined?{stageHooks:{status:'invalid',reason:'Unexpected finalization error'}}:{}),
          failures:[{source:'Telemetry collection',reason:'Unexpected finalization error'}],
          placement:{endProblems:launchAt===undefined?[]:['End placement could not be verified']},
        }));
        if(telemetrySummary.placement.endProblems.length) {
          placementFailed=true;
          failed=true;
          cellStatus.status='setup-failure';
          diagnosticError=cellStatus.reason=telemetrySummary.placement.endProblems.join('; ');
        }
        const stageResult=telemetrySummary.stageHooks;
        const telemetryReason=stageResult && 'reason' in stageResult ? stageResult.reason : undefined;
        const stageInvalidation=stageCellInvalidation(cellStatus,stageBuild,telemetryReason);
        if(stageInvalidation) {
          cellStatus.status=stageInvalidation.status;
          diagnosticError=cellStatus.reason=stageInvalidation.reason;
        }
        cellStatus.telemetryFailures=telemetrySummary.failures.length;
        if(aMixed) cellStatus.refusals='refusals' in telemetrySummary ? telemetrySummary.refusals : {status:'not available'};
        if(cellStatus.telemetryFailures) console.error(`${scope}: ${id} recorded ${cellStatus.telemetryFailures} telemetry issues`);
        diagnosticReport={...diagnosticTags,...(stageHooks?{stageTelemetryNotes}:stageCoverageMetadata),cell:diagnosticCell,commit:commits[cell.arm],status:cellStatus.status,
          timeoutNote:diagnosticTimeoutNotes[cell.arm],outcomes:placementFailed?undefined:diagnosticOutcome,error:diagnosticError,
          poolAcquireTimeouts:telemetrySummary.appLogs==='not available'?'not available':telemetrySummary.appLogs.poolAcquireTimeouts,
          telemetry:telemetrySummary};
      }
      try{await removeSampler();}catch{cleanupErrors.push(`${id}: PostgreSQL sampler cleanup failed`);}
      if(generatorName){
        try{removeWorkloadContainer(docker,generatorName);generatorName=undefined;}
        catch{cleanupErrors.push(`${id}: Generator cleanup failed`);}
      }
      try{dc('down','--volumes','--remove-orphans');activeCompose=undefined;activeEnv=undefined;}catch{cleanupErrors.push(`${id}: Compose cleanup failed`);}
      rmSync(privateDir,{recursive:true,force:true});
      if(diagnosticReport) save(`${dir}/diagnostic-summary.json`,diagnosticReport);
      if(diagnosticCell) saveSummary();
      if(cleanupErrors.length)throw new Error('Cleanup failed');
      if(placementFailed)throw new Error('Placement verification failed');
    }
    if(!diagnosticCell)saveSummary();
  }
} catch(error) {
  failed=true;
  if(error instanceof PlacementError) {
    setupFailure=error.message;
    console.error(`${scope}: setup failure: ${setupFailure}`);
  }
  // Child-process errors may contain seed SQL and credentials. Never serialize them.
  console.error(`${scope}: runner failed (${error instanceof Error&&error.message==='Interrupted'?'interrupted':'details suppressed'}); inspect completed external artifacts.`);
} finally {
  try{await removeSampler();}catch{cleanupErrors.push('Final PostgreSQL sampler cleanup failed');}
  if(generatorName){try{removeWorkloadContainer(docker,generatorName);}catch{cleanupErrors.push('Final generator cleanup failed');}}
  if(activeCompose){try{command('docker',[...activeCompose,'down','--volumes','--remove-orphans'],undefined,activeEnv);}catch{cleanupErrors.push('Final Compose cleanup failed');}}
  for(const tag of buildTags) {try{if(docker('image','ls','-q',tag))docker('image','rm',tag);}catch{cleanupErrors.push(`${tag}: image cleanup failed`);}}
  try{if(docker('image','ls','-q',k6Tag))docker('image','rm',k6Tag);}catch{cleanupErrors.push('Generator image cleanup failed');}
  rmSync(scratch,{recursive:true,force:true});
  const complete=!failed&&!interrupted&&!cleanupErrors.length&&(diagnostic?cells.every(cell=>cell.status!=='not started'):runs.length===sequence.length);
  saveSummary(complete,true);
  process.off('SIGINT',stop);process.off('SIGTERM',stop);
}
console.log(`${scope}: artifacts ${output}`);
process.exitCode=failed||interrupted||cleanupErrors.length||(rehearsal&&!rehearsalClean)?1:0;
