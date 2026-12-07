// Linux or local Mac worker. This file is transported with the existing harness, not installed globally.
import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, appendFileSync, existsSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { availableParallelism } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { lines, parseSend } from './dms-formal-results.ts';
import { currentGroup, stopRecordedGroups } from './dms-formal-groups.ts';
import { checked, execute, type Executor } from './dms-formal-exec.ts';
import { mixedLoad, fixturePairs, type MixedScenario } from './dms-formal-scenarios.ts';
import { quote } from './dms-formal-config.ts';
import { statSync, renameSync, chmodSync } from 'node:fs';
import { copyVolume, removeCopy } from './dms-formal-copy.ts';
import { requireHeadroom, HeadroomError, directoryBytes, GiB, summaryLimit, restoreHeadroomBytes } from './dms-formal-storage.ts';
import { captureAppLogs } from './dms-formal-logs.ts';
import { histogramsSql } from './dms-formal-histograms.ts';
import { applyBaselinePatch, checkoutSource, toolchainBases } from './dms-formal-source.ts';
import { localDockerArgs, revisionLabel, type LocalImages } from './dms-formal-images.ts';
import { overheadOrder } from './dms-formal-overhead.ts';
import { reportOverheadArm } from './dms-formal-overhead-results.ts';
import { scaledLoad, localCopy, sha256File, harnessCaddyfile, type LocalLimits } from './dms-formal-local.ts';
import { reportPilot } from './dms-formal-pilot.ts';
import { reportAttempt } from './dms-formal-results.ts';
import { failureDetails, restoreSpace, workerLog, writeDiagnostic, type DiagnosticWriter, type ProbeDocker } from './dms-formal-diagnostics.ts';
import { postgresCommand, seedRehearsal } from './dms-formal-seed-diagnostic.ts';
import { localPlatform, localHostIdentity, ubuntuMachine, ubuntuRelative, macRelative } from './dms-formal-platform.ts';
import { generatorRoute, proxyBinding, ubuntuHttpsPort } from './dms-formal-network.ts';
import { localPreflight } from './dms-formal-preflight.ts';
import { containerCpuArgs } from './harness-core/frequency-container-args.ts';
import { composePlacement, type Placement } from './slice5/ubuntu-placement.ts';
import { initPlacementGate, recordPlacement, runUbuntuContainer } from './dms-formal-placement.ts';
export type HostState = { ubuntuMachine?:string; seedInstrumentation?:true; seedDiagnostic?:boolean; seedBaseline?:boolean; seedRehearsal?:boolean; target?:'local'|'ssh';loadScale?:string;limits:LocalLimits;sourceCheckout?:string;localRoot?:string;pilot?:boolean;pilotSeconds?:number;localImages?:LocalImages;label?:string; overhead?:boolean; patchSha256?:string; id: string; sha: string; role: 'app' | 'db' | 'generator'; mode: 'formal' | 'smoke'; scenario: MixedScenario; appAddress: string; dbAddress: string; dbPassword: string; appPassword: string; setupToken: string; k6: string; postgres: string; caddy: string; nodeVersion: string; generatorTarget:string; attempts:number };
const root = resolve(import.meta.dirname,'../..');
const statePath = `${root}/state.json`;
let cleaning = false;
const docker = (args: string[], input?: string, timeout = 120000) => {
  if (!cleaning && existsSync(`${root}/stopping`)) throw new Error('Run has been stopped');
  return checked(execute, { program:'docker', args:state().target==='local'?localDockerArgs(args):args, input, timeout,captureStderr:true });
};
const command = (program: string, args: string[], timeout = 120000) => checked(execute, { program,args,timeout,captureStderr:true });
const save = (path: string, value: unknown) => writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value,null,2), { mode: 0o600 });
const placementRecord = (path:string) => (entry:Placement) => {
  save(path,entry);
  if(entry.problem)writeDiagnostic(workerLog,{event:'placement-failure',...entry});
};
const verifyServer = (name:string,path:string) => recordPlacement(docker,name,'server',placementRecord(path));
// The seed diagnostic stops after the seed, so it never starts the baseline arm.
// The seed diagnostic baseline arm runs the formal seed on the formal DB command: only the instrumented arm adds the
// diagnostic PostgreSQL logging and the batch clocks.
export const instrumentedSeed = (s: Pick<HostState,'seedDiagnostic'|'seedBaseline'>) => !!s.seedDiagnostic && !s.seedBaseline;
export const dbPostgresCommand = (s: Pick<HostState,'seedDiagnostic'|'seedBaseline'>) => postgresCommand(instrumentedSeed(s));
export const seedScriptArgs = (s: Pick<HostState,'seedDiagnostic'|'seedBaseline'>, script: string) => instrumentedSeed(s) && script==='dms-formal-seed' ? ['--seed-diagnostic'] : [];
// The seed size: the formal fixture (10 Organizations, 5,000,000 Messages each), the smoke fixture (1 Organization) and
// the pilot fixture (10 Organizations) with one Message per DM pair, or the seed diagnostic rehearsal.
type SeedSizeState = Pick<HostState,'mode'|'pilot'|'seedRehearsal'>;
export const seedOrganizations = (s: SeedSizeState) => s.seedRehearsal ? seedRehearsal.organizations : s.mode==='smoke' ? 1 : 10;
export const seedMessagesPerOrganization = (s: SeedSizeState) => s.seedRehearsal ? seedRehearsal.batchesPerOrganization*250*100 : s.mode==='smoke'||s.pilot ? 50000 : 5000000;
// DM_FORMAL_SEED_BATCHES is always set ('' is every batch) so an exported shell value cannot shrink a full-size seed.
export const seedSizeEnv = (s: SeedSizeState) => ({ DM_FORMAL_SMOKE:s.mode === 'smoke'||s.pilot ? '1' : '0', DM_FORMAL_SEED_ORGS:s.pilot?'10':'', DM_FORMAL_SEED_BATCHES:'',
  ...(s.seedRehearsal ? { DM_FORMAL_SEED_ORGS:String(seedRehearsal.organizations), DM_FORMAL_SEED_BATCHES:String(seedRehearsal.batchesPerOrganization) } : {}) });
export { preflightMarks } from './dms-formal-preflight.ts';
export const buildsBaseline = (s: Pick<HostState,'target'|'overhead'|'pilot'|'seedDiagnostic'>) => s.target!=='local' && !!s.overhead && !s.pilot && !s.seedDiagnostic;
function state(): HostState { return JSON.parse(readFileSync(statePath,'utf8')); }
function image(s: HostState, arm: 'B'|'C' = 'C') {
  if(s.target!=='local')return s.id+(arm==='B'?':baseline':':release');
  const pin=arm==='B'?s.localImages?.baseline:s.localImages?.candidate;
  if(!pin)throw new Error('Missing verified local image pin');
  return pin.imageId;
}
const compose = (s: HostState) => ['compose','--env-file',`${root}/compose.env`,'-p',s.id,'-f',`${root}/source/load/compose.yml`,'-f',`${root}/db.json`];
const sql = (s: HostState, input: string) => docker(['exec','-i',`${s.id}-db-1`,'psql','-X','-U','fukulow','-d','fukulow','-v','ON_ERROR_STOP=1','-At'], input, 600000);
const countsSql = "SELECT json_build_object('organizations',(SELECT count(*) FROM organizations),'members',(SELECT count(*) FROM users),'dms',(SELECT count(*) FROM channels WHERE kind='dm'),'grants',(SELECT count(*) FROM channel_members WHERE dm_created_at IS NOT NULL),'messages',(SELECT count(*) FROM messages),'discovery',(SELECT count(*) FROM dm_discovery),'counters',(SELECT count(*) FROM dm_discovery_counters));";
async function preflight(s: HostState) {
  const info = JSON.parse(await docker(['info','--format','{{json .}}']));
  if(s.target==='local') {
    const record=await localPreflight(s,root,info,{command,docker});
    save(root+'/preflight.json',record);return record;
  }
  const machine = await command('cat',['/etc/machine-id']);
  const memory = Number((await command('cat',['/proc/meminfo'])).match(/MemTotal:\s+(\d+)/)?.[1])*1024;
  const diskRoot=s.role==='db'?info.DockerRootDir:root;
  requireHeadroom(diskRoot,s.mode==='smoke'?2*GiB:(s.role==='generator'?(100+100*s.attempts):s.role==='db'?400:10)*GiB);
  const disk = await command('df',['-B1','--output=size,avail',diskRoot]);
  const diskNumbers = disk.trim().split('\n').at(-1)!.trim().split(/\s+/).map(Number);
  const fs = await command('findmnt',['-J','-T',diskRoot,'-o','SOURCE,FSTYPE,OPTIONS']);
  const source=JSON.parse(fs).filesystems[0].source.split('[')[0];
  const blocks = await command('lsblk',['-J','-o','NAME,TYPE,ROTA,SIZE,MOUNTPOINTS',...(source.startsWith('/dev/') ? ['-s',source] : [])]);
  const clock = await command('timedatectl',['show','--property=NTPSynchronized','--value']);
  const limits = await command('sh',['-c','ulimit -Hn; cat /proc/sys/fs/file-max /proc/sys/net/ipv4/ip_local_port_range']);
  const cpu = await command('lscpu',['-J']);
  const node = await command('node',['--version']);
  const running = await docker(['ps','-q']);
  const record = { machine, memory, disk, fs:JSON.parse(fs), blocks:JSON.parse(blocks), clock, limits, cpu:JSON.parse(cpu), kernel:await command('uname',['-a']), docker:info, compose:await docker(['compose','version']), node, running };
  save(`${root}/preflight.json`,record);
  if(s.role!=='generator')await command('ssh',['-o','BatchMode=yes','-o','ConnectTimeout=10','-o','StrictHostKeyChecking=yes',s.generatorTarget,'true']);
  if (process.platform !== 'linux' || node !== `v${s.nodeVersion}` || clock !== 'yes') throw new Error('Linux, exact Node version and synchronized NTP required');
  if (running) throw new Error('Dedicated hosts must have no running Docker containers');
  if (info.Warnings?.some((value:string)=>/No (memory|cpu|cpuset)|No swap limit/.test(value))) throw new Error('Docker resource enforcement unavailable');
  if (info.SecurityOptions?.some((value: string) => value.includes('rootless')) || !info.CgroupVersion) throw new Error('Docker CPU/cgroup enforcement required');
  // The standalone SSH workers use Docker's per-container admission limit.
  // Ubuntu local mode verifies the separate #796 masks before reaching this path.
  if (s.role !== 'generator' && !(info.NCPU >= (s.mode === 'smoke' ? 1 : 8)))
    throw new Error('Docker would refuse the configured app/DB CPU quota on the dedicated SSH host');
  if (s.role === 'generator' && s.mode !== 'smoke' && availableParallelism() < 8)
    throw new Error('Dedicated generator host requires at least 8 CPUs available to the harness');
  if (Number(limits.split('\n')[0]) < 65536) throw new Error('Hard nofile limit below 65536');
  if (s.mode !== 'smoke') {
    const minRam = s.role === 'db' ? 32 : s.role === 'generator' ? 16 : 4;
    if (memory < minRam*1024**3 || info.MemTotal < minRam*1024**3) throw new Error('Insufficient host/Docker RAM');
    if (s.role === 'db' && (diskNumbers[0] < 500*1024**3 || diskNumbers[1] < 400*1024**3)) throw new Error('DB needs local SSD >=500 GiB and >=400 GiB free for seed and snapshot');
    if (s.role === 'db' && (!source.startsWith('/dev/') || /"rota":\s*true/.test(blocks) || !/"rota":\s*false/.test(blocks) || /nfs|cifs|overlay/.test(fs))) throw new Error('DB storage must be a local SSD filesystem');
  }
  return record;
}
async function clone(s: HostState) {
  await checkoutSource(execute,s.target==='local'?s.sourceCheckout!:'https://github.com/tkakkie/fukulow.git',root+'/source',s.sha,s.target==='local');
  if(readFileSync(`${root}/source/.node-version`,'utf8').trim()!==s.nodeVersion)throw new Error('Source/operator Node pins differ');
  save(`${root}/source-toolchains.json`,{sha:s.sha,node:readFileSync(`${root}/source/.node-version`,'utf8').trim(),rust:readFileSync(`${root}/source/rust-toolchain.toml`,'utf8'),dockerfile:readFileSync(`${root}/source/Dockerfile`,'utf8')});
}
export function makeDbInitFilesAccessible(directory:string) {
  // PostgreSQL switches UID before reading the bind mounts and sources shell files it cannot execute.
  for(const name of ['init-db-roles.sh','db-roles.sql','db-role-settings.sql','db-grants.sql']) {
    const path=`${directory}/${name}`;
    chmodSync(path,(statSync(path).mode & 0o777) | (name==='init-db-roles.sh'?0o555:0o444));
  }
}
async function database(s: HostState) {
  save(`${root}/image.json`,await docker(['image','inspect',image(s)]));
  await clone(s);
  if (!readFileSync(`${root}/source/load/compose.yml`,'utf8').includes(s.postgres)) throw new Error('PostgreSQL pin differs from requested SHA');
  save(`${root}/compose.env`, `LOAD_PROJECT=${s.id}\nLOAD_APP_IMAGE=${image(s)}\nLOAD_DB_PASSWORD=${s.dbPassword}\nLOAD_APP_PASSWORD=${s.appPassword}\nLOAD_SETUP_TOKEN=${s.setupToken}\nLOAD_PORT=18151\n`);
  const local=s.target==='local';
  if(s.ubuntuMachine)makeDbInitFilesAccessible(root+'/source/deploy');
  if(local)await docker(['network','create','--label',`dm-formal=${s.id}`,`${s.id}-edge`]);
  const memory = local?s.limits.dbMemory:s.mode === 'smoke' ? '2g' : '32g';
  const gate = s.ubuntuMachine ? initPlacementGate(root+'/migration-gate') : undefined;
  save(`${root}/db.json`,{ services:{ db:{ ...(local?{image:s.postgres.replace(/:[^/:@]+@/,'@'),pull_policy:'never'}:{}), cpus:local?s.limits.dbCpu:s.mode === 'smoke' ? 1 : 8, mem_limit:memory, ...(local?{}:{ports:['5432:5432']}), volumes:[`${s.id}-data:/var/lib/postgresql`], command:dbPostgresCommand(s), ...(gate?composePlacement:{}) },
    ...(gate?{migrate:{...composePlacement,volumes:[gate.mount],
      entrypoint:['/bin/sh',...gate.command.map(arg=>arg.replaceAll('$',()=>'$$')),'fukulow-server','migrate']}}:{}) },
    ...(local?{networks:{default:{external:true,name:s.id+'-edge'}}}:{}), volumes:{ [`${s.id}-data`]:{name:`${s.id}-data`,labels:{'dm-formal':s.id}} } });
  await docker([...compose(s),'up','-d','--no-build',...(s.target==='local'?['--pull','never']:[]),'--wait','db'],undefined,180000);
  if(gate) {
    await verifyServer(s.id+'-db-1',root+'/placement-db.json');
    await docker([...compose(s),'up','-d','--no-build','--pull','never','--no-deps','migrate']);
    const migrate = s.id+'-migrate-1';
    await verifyServer(migrate,root+'/placement-migrate.json');
    gate.open();
    if(await docker(['wait',migrate],undefined,600000)!=='0')throw new Error('Migration failed');
  } else await docker([...compose(s),'run','--rm',...(s.target==='local'?['--pull','never']:[]),'migrate'],undefined,600000);
  await sql(s,'CREATE EXTENSION IF NOT EXISTS pg_stat_statements;');
  save(`${root}/base-images.json`, await docker(['image','inspect',s.postgres]));
  const guards = await sql(s,"SELECT NOT rolsuper AND NOT rolbypassrls FROM pg_roles WHERE rolname='fukulow_app'; SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename NOT IN ('accounts','account_sessions','_sqlx_migrations') AND NOT rowsecurity;");
  if (guards !== 't\n0') throw new Error('Restricted app role/RLS check failed');
  save(`${root}/db-guards.txt`,guards);
  save(`${root}/db-caps.json`,await docker(['inspect',`${s.id}-db-1`]));
}
async function app(s: HostState) {
  if(s.target!=='local')await docker(['network','create','--label',`dm-formal=${s.id}`,`${s.id}-edge`]);
  save(`${root}/app.env`, `DATABASE_URL=postgres://fukulow_app:${s.appPassword}@${s.dbAddress}:5432/fukulow\nFUKULOW_DB_MAX_CONNECTIONS=32\nFUKULOW_COOKIE_SECURE=true\nFUKULOW_ADDR=0.0.0.0:8080\nFUKULOW_SETUP_TOKEN=${s.setupToken}\nFUKULOW_TRUSTED_PROXIES=${s.id}-caddy\nFUKULOW_CLIENT_IP_HEADER=x-forwarded-for\n`);
  // Resolve the proxy's address first, preserving production trusted-proxy semantics.
  const caddyfile = harnessCaddyfile(readFileSync(`${root}/harness/deploy/Caddyfile`,'utf8'),s.target==='local',s.ubuntuMachine?ubuntuHttpsPort:undefined);
  save(`${root}/Caddyfile`,caddyfile);
  await docker(['volume','create','--label',`dm-formal=${s.id}`,`${s.id}-caddy-data`]);
  await docker(['run','-d','--log-driver','json-file','--log-opt','max-size=10m','--log-opt','max-file=3','--name',`${s.id}-caddy`,'--label',`dm-formal=${s.id}`,'--network',`${s.id}-edge`,...proxyBinding(s.target,!!s.ubuntuMachine,s.appAddress),...(s.ubuntuMachine?containerCpuArgs('server'):[]),'-v',`${root}/Caddyfile:/etc/caddy/Caddyfile:ro`,'-v',`${s.id}-caddy-data:/data`,s.caddy]);
  if(s.ubuntuMachine)await verifyServer(s.id+'-caddy',root+'/placement-caddy.json');
  const proxy = await docker(['inspect','--format','{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',`${s.id}-caddy`]);
  const env = readFileSync(`${root}/app.env`,'utf8').replace(`${s.id}-caddy`,proxy);
  save(`${root}/app.env`,env);
  await launchApp(s);
  await docker(['cp',`${s.id}-caddy:/data/caddy/pki/authorities/local/root.crt`,`${root}/ca.crt`]);
  save(`${root}/image.json`,await docker(['image','inspect',image(s)]));
}
async function launchApp(s:HostState,tag=image(s),attempt=0) {
  await docker(['run','-d','--log-driver','json-file','--log-opt','max-size=10m','--log-opt','max-file=3','--name',`${s.id}-app-1`,'--label',`dm-formal=${s.id}`,'--network',`${s.id}-edge`,'--network-alias','app',...(s.ubuntuMachine?containerCpuArgs('server'):[]),'--cpus',s.target==='local'?String(s.limits.appCpu):s.mode === 'smoke' ? '1' : '8','--memory',s.target==='local'?s.limits.appMemory:s.mode === 'smoke' ? '1g' : '4g','--ulimit','nofile=65536:65536','--env-file',`${root}/app.env`,tag]);
  if(s.ubuntuMachine)await verifyServer(s.id+'-app-1',root+`/placement-app${attempt?'-'+attempt:''}.json`);
  for (let i=0;i<60;i++) {
    const probe = await execute({program:'docker',args:['exec',`${s.id}-app-1`,'fukulow-server','probe'],timeout:5000});
    if (probe.code === 0) break;
    if (i === 59) throw new Error('App readiness timeout');
    await delay(1000);
  }
  save(`${root}/app-caps.json`,await docker(['inspect',`${s.id}-app-1`]));
}
async function seed(s: HostState) {
  const started = Date.now();
  const env = { ...process.env, DM_DB_CONTAINER:`${s.id}-db-1`, DM_FORMAL_SEED:'1', DM_FORMAL_SCENARIO:s.scenario, ...seedSizeEnv(s), DM_FORMAL_OUT:`${root}/formal`, DM_SEED_OUT:`${root}/deep.json`, DM_OUTPUT:root, BASE_URL:`https://${s.appAddress}`, NODE_EXTRA_CA_CERTS:`${root}/ca.crt`, DM_QUERY_SOURCE:`${root}/source`, DM_PROBE_SAMPLES:'1', DM_SEND_PROBE_SAMPLES:'1' };
  const run = async (script: string) => {
    // Spawned seed/probe children inherit only this private configuration; their output is private.
    await checked(execute,{program:process.execPath,args:[`${root}/harness/load/${script}.ts`,...seedScriptArgs(s,script)],env,timeout:24*60*60*1000,log:s.seedDiagnostic?undefined:`${root}/${script}.log`});
  };
  await run('dms-formal-seed'); await run('dms-seed'); await run('dms-probe');
  const checks=[];
  for(let o=0;o<seedOrganizations(s);o++) {
    const fixture=JSON.parse(readFileSync(`${root}/formal/org-${o}.json`,'utf8'));
    const request=async(index:number,path:string,expected:number,body?:unknown)=>{
      const response=await fetch(`https://${s.appAddress}/api/v1/orgs/${fixture.organization}${path}`,{method:body?'POST':'GET',signal:AbortSignal.timeout(10000),headers:{Authorization:`Bearer ${fixture.members[index].token}`,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
      await response.text();if(response.status!==expected)throw new Error('Fixture permission/renewal check failed');
    };
    await request(0,'/dms',200);await request(900,'/dms',200);
    await request(900,'/dms',403,{member_id:fixture.members[901].id});
    await request(900,`/channels/${fixture.members[900].channel}/messages`,201,{client_message_id:randomUUID(),body:'x'.repeat(1024)});
    const renewal=fixture.renewals.at(-1);
    await request(renewal.caller,`/channels/${renewal.channel}/messages`,409,{client_message_id:randomUUID(),body:'x'.repeat(1024)});
    await request(renewal.caller,'/dms',200,{member_id:fixture.members[renewal.peer].id,renew:true});
    await request(renewal.caller,`/channels/${renewal.channel}/messages`,201,{client_message_id:randomUUID(),body:'x'.repeat(1024)});
    checks.push({organization:o,memberList:200,guestList:200,guestOpen:403,guestSend:201,lapsedPeerSend:409,actualRenewal:200,afterRenewalSend:201,renewalPool:fixture.renewals.length});
  }
  save(`${root}/fixture-checks.json`,checks);
  await sql(s,'VACUUM(ANALYZE);');
  save(`${root}/fixture-histograms.json`,await sql(s,histogramsSql));
  const seeded=await sql(s,countsSql), actual=JSON.parse(seeded), orgs=seedOrganizations(s);
  const {historical,supplemental}=fixturePairs(s.scenario),pairCount=historical.length+supplemental.length;
  const expected={organizations:orgs+1,members:orgs*1000+10000,dms:orgs*pairCount+14999,grants:orgs*pairCount*2+29998,messages:orgs*seedMessagesPerOrganization(s)+3*orgs+2};
  save(`${root}/fixture-count-check.json`,{actual,expected});
  if(Object.entries(expected).some(([key,value])=>actual[key]!==value))throw new Error('Seed row counts differ from the explicit fixture/probe additions');
  save(`${root}/seed-counts.json`,seeded);
  save(`${root}/seed-duration.json`,{ms:Date.now()-started});
  if(!s.seedDiagnostic && !s.seedInstrumentation)await snapshot(s);
}

async function snapshot(s: HostState) {
  await docker([...compose(s),'stop','db']);
  await docker(['volume','create','--label',`dm-formal=${s.id}`,`${s.id}-snapshot`]);
  await copyVolume(execute,s.id,0,s.id+'-data',s.id+'-snapshot',s.target==='local'?s.postgres.replace(/:[^/:@]+@/,'@'):s.postgres,false,s.target==='local',undefined,
    s.ubuntuMachine?{directory:root+'/copy-gate-0',save:placementRecord(root+'/placement-copy-0.json')}:undefined);
  if(s.overhead)save(`${root}/overhead-snapshot.json`,await docker(['volume','inspect',s.id+'-snapshot']));
}
export async function restoreVolumes(
  s: Pick<HostState,'id'|'target'|'postgres'|'mode'|'pilot'|'ubuntuMachine'>, attempt:number,
  {directory,stopDb,dockerInfo,exec=execute,probe,write=workerLog,readPlacement}:
  {directory:string;stopDb:()=>Promise<string>;dockerInfo:()=>Promise<string>;exec?:Executor;probe?:ProbeDocker;write?:DiagnosticWriter;readPlacement?:(path:string)=>string},
) {
  const local=s.target==='local';
  const postgres=local?s.postgres.replace(/:[^/:@]+@/,'@'):s.postgres;
  const readSpace=()=>restoreSpace(directory,s.id,postgres,attempt,probe,s.ubuntuMachine?{
    directory:directory+`/space-gate-${attempt}`,save:placementRecord(directory+`/placement-space-${attempt}.json`),read:readPlacement,
  }:undefined);
  if(!s.ubuntuMachine)writeDiagnostic(write,await readSpace());
  const start=Date.now();
  await stopDb();
  const required=s.mode==='smoke'||s.pilot?2*GiB:restoreHeadroomBytes;
  if(s.ubuntuMachine) {
    const space=await readSpace();
    writeDiagnostic(write,space);
    const free=space.dataFreeBytes===null||space.snapshotFreeBytes===null?null:Math.min(space.dataFreeBytes,space.snapshotFreeBytes);
    if(free===null||free<required)throw new HeadroomError('Docker volumes',required,free);
  } else requireHeadroom(local?directory:JSON.parse(await dockerInfo()).DockerRootDir,required);
  await copyVolume(exec,s.id,attempt,s.id+'-snapshot',s.id+'-data',postgres,true,local,error=>{
    writeDiagnostic(write,{event:'restore-copy-failure',step:'restore',attempt,...failureDetails(error)});
  },s.ubuntuMachine?{directory:directory+`/copy-gate-${attempt}`,save:placementRecord(directory+`/placement-copy-${attempt}.json`),read:readPlacement}:undefined);
  return start;
}
async function restore(s: HostState, attempt: number) {
  const start = await restoreVolumes(s,attempt,{
    directory:root,
    stopDb:()=>docker([...compose(s),'stop','db']),
    dockerInfo:()=>docker(['info','--format','{{json .}}']),
  });
  await docker([...compose(s),'up','-d','--no-build',...(s.target==='local'?['--pull','never']:[]),'--wait','db']);
  if(s.ubuntuMachine)await verifyServer(s.id+'-db-1',root+`/placement-db-${attempt}.json`);
  const counts = await sql(s,countsSql);
  save(`${root}/restore-${attempt}.json`,{ms:Date.now()-start,counts:JSON.parse(counts)});
  if(s.overhead) {
    const snapshot=await docker(['volume','inspect',s.id+'-snapshot']);
    mkdirSync(`${root}/attempt-${attempt}`,{recursive:true,mode:0o700});
    const placement=s.ubuntuMachine?{
      space:JSON.parse(readFileSync(`${root}/placement-space-${attempt}.json`,'utf8')),
      copy:JSON.parse(readFileSync(`${root}/placement-copy-${attempt}.json`,'utf8')),
    }:undefined;
    save(`${root}/attempt-${attempt}/overhead-restore.json`,{snapshot,expectedSnapshot:readFileSync(`${root}/overhead-snapshot.json`,'utf8'),...(placement?{placement}:{})});
  }
  if (counts !== readFileSync(`${root}/seed-counts.json`,'utf8')) throw new Error('Restored row counts differ');
  save(`${root}/histograms-before-${attempt}.json`,await sql(s,histogramsSql));
  await sql(s,'SELECT pg_stat_statements_reset();');
}
async function observe(s: HostState, attempt: number, until: number) {
  const directory = `${root}/attempt-${attempt}`; mkdirSync(directory,{recursive:true,mode:0o700});
  const name = `${s.id}-${s.role}-1`;
  const ubuntuBefore=s.ubuntuMachine?await observePlacement(s,directory,'before'):undefined;
  const stopLogs=s.role==='app'||s.overhead ? captureAppLogs(directory,['logs','--follow','--timestamps','--since',await docker(['inspect','--format','{{.State.StartedAt}}',name]),name],undefined,undefined,s.role,s.target==='local'?'SIGKILL':'SIGTERM') : undefined;
  const before=s.overhead?await observation(s,ubuntuBefore):undefined;
  try {
    let previous: { at:number; usage:number } | undefined;
    let next = Date.now();
    while (Date.now()<until) {
      const start = Date.now();
      try {
        const raw = await docker(['exec',name,'sh','-c','cat /sys/fs/cgroup/cpu.stat /proc/1/status']);
        const usage = Number(raw.match(/usage_usec (\d+)/)?.[1]), rss = Number(raw.match(/VmRSS:\s+(\d+)/)?.[1]);
        const identity=s.overhead?await containerIdentity(name):undefined;
        const row = { identity, at:start, intervalMs:previous ? start-previous.at : null, cpu:previous ? (usage-previous.usage)/((start-previous.at)*1000) : null, rssKiB:Number.isFinite(rss) ? rss : null };
        appendFileSync(`${directory}/resources-${s.role}.jsonl`,JSON.stringify(row)+'\n',{mode:0o600});
        previous = {at:start,usage};
        if(s.role==='db') appendFileSync(`${directory}/db-activity.jsonl`, JSON.stringify({at:start,activity:JSON.parse(await sql(s,"SELECT json_build_object('connections',count(*),'active',count(*) FILTER(WHERE state='active'),'lockWaiters',count(*) FILTER(WHERE wait_event_type='Lock')) FROM pg_stat_activity WHERE usename='fukulow_app';"))})+'\n',{mode:0o600});
      } catch { appendFileSync(`${directory}/resource-errors-${s.role}.jsonl`,JSON.stringify({at:start})+'\n',{mode:0o600}); }
      next += 1000; await delay(Math.max(0,next-Date.now()));
    }
  } finally { if(stopLogs)await stopLogs(); }
  const ubuntuAfter=s.ubuntuMachine?await observePlacement(s,directory,'after'):undefined;
  if(s.overhead)save(`${directory}/overhead-observation-${s.role}.json`,{before,after:await observation(s,ubuntuAfter)});
  if (s.role === 'db') save(`${directory}/sql-after.json`,await sql(s,"SELECT coalesce(json_agg(t),'[]') FROM (SELECT query,toplevel,calls,total_exec_time,rows FROM pg_stat_statements ORDER BY calls DESC) t;"));
}
async function generators(s: HostState, attempt: number, epoch: number) {
  const directory = `${root}/attempt-${attempt}`; mkdirSync(directory,{recursive:true,mode:0o700});
  const smoke = s.mode === 'smoke', orgs = smoke ? 1 : 10, load=scaledLoad(s.loadScale);
  const ramp=s.pilot?15:300,warm=s.pilot?15:300,core=s.pilot?s.pilotSeconds!:300;
  const seconds=s.pilot?warm+core+5:605;
  const starts = Array<number>(11).fill(epoch);
  save(`${directory}/window-starts.json`,starts);
  requireHeadroom(root,s.mode==='smoke'||s.target==='local'?2*GiB:100*GiB);
  let storageFault=false;
  const monitor=setInterval(()=>{
    try {requireHeadroom(root,s.mode==='smoke'||s.target==='local'?GiB:20*GiB);if(directoryBytes(directory)>100*GiB)throw new Error('Attempt exceeds 100 GiB raw evidence budget');}
    catch { storageFault=true;void docker(['ps','-q','--filter',`label=dm-formal=${s.id}`]).then(ids=>ids?docker(['stop','--time','1',...ids.split(/\s+/)]):undefined).catch(()=>{}); }
  },5000);
  const generatorBefore=s.overhead?await generatorObservation(s):undefined;
  const configurations:Record<string,string>[]=[];
  let results:{shard:number;code:number}[];
  const route=generatorRoute(s.target,!!s.ubuntuMachine,s.appAddress,s.id+'-edge');
  try { results = await Promise.all(Array.from({length:orgs+1},async(_,index) => {
    const browser = index === orgs, shard = browser ? 10 : index;
    const out = `${directory}/shard-${shard}`; mkdirSync(out,{recursive:true,mode:0o700});
    const settings = { BASE_URL:`https://${route.address}`, DM_FORMAL:'1', DM_FORMAL_SCENARIO:s.scenario, DM_EPOCH:String(epoch), DM_SOCKETS:smoke ? '20' : String(s.overhead?load.socketsPerOrganization:mixedLoad.socketsPerOrganization), DM_SENDERS:smoke ? '10' : String(s.overhead?load.sendersPerOrganization:200), DM_OFFSET:'0', DM_SHARD:'0', DM_RATE:browser ? '0' : smoke ? '2' : String(s.overhead?load.sendsPerOrganization:mixedLoad.sendsPerOrganization), DM_OPEN_RATE:browser ? '0' : smoke ? '1' : String(s.overhead?load.opensPerOrganization:2), DM_BROWSE_RATE:browser ? smoke ? '2' : String(s.overhead?load.browsing:100) : '0', DM_LEDGER:'1', DM_BROWSER_ONLY:browser ? '1' : '0', DM_CONNECT_INTERVAL_MS:smoke ? '1000' : String((s.overhead?ramp:mixedLoad.rampSeconds)*100), DM_SEND_START:smoke ? '30' : String(s.overhead?ramp:300), DM_SECONDS:smoke ? '95' : s.overhead?String(seconds):'2345', SSL_CERT_FILE:'/ca.crt', DM_SMOKE:smoke ? '1' : '0' };
    if(s.overhead)Object.assign(settings,{DM_LOAD_SCALE:load.factor});
    if(s.target==='local')Object.assign(settings,{DM_FORMAL_TARGET:'local'});
    if(s.ubuntuMachine)Object.assign(settings,{DM_FORMAL_LABEL:ubuntuRelative});
    configurations[shard]=settings;
    const name = `${s.id}-k6-${shard}`;
    const options = ['--label',`dm-formal=${s.id}`,'--user',`${process.getuid?.()}:${process.getgid?.()}`,'--ulimit','nofile=65536:65536',...route.args,'--sysctl','net.ipv4.ip_local_port_range=1024 65535',...(s.target==='local'?['--cpus',String(s.limits.generatorCpu),'--memory',s.limits.generatorMemory]:[]),'-v',`${root}/harness:/work:ro`,'-v',`${browser ? root+'/deep.json' : root+`/formal/org-${index}.json`}:/seed.json:ro`,'-v',`${out}:/output`,'-v',`${root}/ca.crt:/ca.crt:ro`,...Object.entries(settings).flatMap(([key,value])=>['-e',`${key}=${value}`])];
    const argv = ['run','--log-format','raw','--out','json=/output/metrics.json','/work/load/dms.ts'];
    const attach=(args:string[])=>execute({program:'docker',args,timeout:(smoke ? 360 : 3000)*1000,log:`${out}/run.log`});
    const result = s.ubuntuMachine
      ? await runUbuntuContainer({directory:out+'/gate',name,role:'client',options,image:s.k6,
        command:['k6',...argv],docker,attach,save:placementRecord(out+'/placement.json')})
      : await attach(['run',...(s.target==='local'?['--pull=never']:[]),...(s.overhead?[]:['--rm']),'--name',name,...options,s.k6,...argv]).catch(() => ({code:124,stdout:''}));
    if(s.overhead) {
      const c=JSON.parse(await docker(['inspect',`${s.id}-k6-${shard}`]))[0];
      save(`${out}/container.json`,{id:c.Id,startedAt:Date.parse(c.State.StartedAt),createdAt:Date.parse(c.Created),restarts:c.RestartCount,exit:c.State.ExitCode,image:c.Image,limits:{cpu:c.HostConfig.NanoCpus,memory:c.HostConfig.Memory,cpuset:c.HostConfig.CpusetCpus,ulimits:c.HostConfig.Ulimits,sysctls:c.HostConfig.Sysctls,network:c.HostConfig.NetworkMode}});
    }
    save(`${out}/exit.json`,{code:result.code}); return {shard,code:result.code};
  }));
  } finally {clearInterval(monitor);}
  save(`${directory}/exits.json`,results);
  const arm=s.pilot?'C':overheadOrder[attempt-1];
  if(s.overhead)save(`${directory}/overhead-context.json`,{target:s.target,label:s.label,...(s.ubuntuMachine?{ubuntuMachine:s.ubuntuMachine}:{}),loadScale:load.factor,load,pilot:s.pilot,arm,sha:s.sha,patchSha256:s.patchSha256,expectedRevision:arm==='B'?s.localImages?.baseline?.revision ?? s.sha:s.sha,expectedImage:s.target==='local'?image(s,arm):JSON.parse(readFileSync(root+'/overhead-images.json','utf8'))[arm],epoch,window:{from:epoch+(ramp+warm)*1000,to:epoch+(ramp+warm+core)*1000},generatorBefore,generatorAfter:await generatorObservation(s),generator:{fixtures:Object.fromEntries(Array.from({length:11},(_,i)=>{const path=i===10?'deep.json':'formal/org-'+i+'.json';return [path,createHash('sha256').update(readFileSync(root+'/'+path)).digest('hex')];})),configurations,host:s.target==='local'?localHostIdentity(localPlatform()):await command('cat',['/etc/machine-id']),node:await command('node',['--version']),docker:await docker(['version','--format','{{json .}}']),k6:await docker(['image','inspect','--format','{{.Id}}',s.k6]),settings:{...load,scenario:'main',ramp,warm,core,seconds},harness:createHash('sha256').update(readFileSync(root+'/harness.tgz')).digest('hex')},toolchains:JSON.parse(readFileSync(root+'/source-toolchains.json','utf8'))});
  if(storageFault) {save(`${directory}/storage-failure.json`,{failed:true,operation:'generator-storage-monitor'});throw new Error('Generator storage budget/headroom failed');}
  const drained = { attempted:0, succeeded:0, failed:0 };
  for (const {shard} of results) {
    if (shard === 10) continue;
    const seed = JSON.parse(readFileSync(`${root}/formal/org-${shard}.json`,'utf8')) as {members:{id:string;token:string}[]};
    const tokens = new Map(seed.members.map(member=>[member.id,member.token]));
    const pending = new Set<Promise<void>>();
    for await (const line of lines(`${directory}/shard-${shard}/run.log`)) {
      const row = parseSend(line); if (!row || row.status === 201) continue;
      drained.attempted++;
      const task = (async()=>{
        try {
          const response = await fetch(`https://${s.appAddress}/api/v1/orgs/${row.organization}/channels/${row.channel}/messages`,{method:'POST',signal:AbortSignal.timeout(10000),headers:{Authorization:`Bearer ${tokens.get(row.member)}`,'Content-Type':'application/json'},body:JSON.stringify({client_message_id:row.client_message_id,body:JSON.stringify({sent:row.started,phase:'mixed',text:'x'.repeat(976)})})});
          await response.text(); if(response.status===201)drained.succeeded++;else drained.failed++;
        }catch{drained.failed++;}
      })();
      pending.add(task);void task.finally(()=>pending.delete(task));
      if(pending.size>=32)await Promise.race(pending);
    }
    await Promise.all(pending);
  }
  save(`${directory}/drain.json`,drained);
}
async function durable(s: HostState, attempt: number) {
  const directory = `${root}/attempt-${attempt}`; mkdirSync(directory,{recursive:true,mode:0o700});
  // Seed bodies have no mixed timestamp; include every workload row, not just acknowledged ids.
  await checked(execute,{program:'docker',args:['exec','-i',`${s.id}-db-1`,'psql','-X','-U','fukulow','-d','fukulow','-v','ON_ERROR_STOP=1','-At'],input:"SELECT json_build_object('organization',organization_id,'member',sender,'channel',channel_id,'client_message_id',client_message_id,'id',id,'seq',seq) FROM messages WHERE body LIKE '{\"sent\":%\"phase\":\"mixed\"%';",timeout:600000,log:`${directory}/durable.jsonl`});
  save(`${directory}/counts-after.json`,await sql(s,countsSql));
  save(`${directory}/histograms-after.json`,await sql(s,histogramsSql));
}
async function cleanup(s: HostState) {
  cleaning = true; save(`${root}/stopping`,'stopped');
  await stopRecordedGroups(root);
  // Enumerate only exact run-owned labels plus the known Compose project label.
  for (const filter of [`label=dm-formal=${s.id}`,`label=com.docker.compose.project=${s.id}`]) {
    const ids = (await docker(['ps','-aq','--filter',filter])).split(/\s+/).filter(Boolean);
    if (ids.length) await docker(['rm','-fv',...ids]);
  }
  for (const kind of ['network','volume']) for (const filter of [`label=dm-formal=${s.id}`,`label=com.docker.compose.project=${s.id}`]) {
    const ids = (await docker([kind,'ls','-q','--filter',filter])).split(/\s+/).filter(Boolean);
    if (ids.length) await docker([kind,'rm',...ids]);
  }
  if(s.target!=='local') {
    if(await docker(['image','ls','-q',image(s)]))await docker(['image','rm',image(s)]);
    if(s.overhead && s.role==='app' && await docker(['image','ls','-q',image(s,'B')]))await docker(['image','rm',image(s,'B')]);
  }
  save(`${root}/cleanup-retained.json`,{privateScratch:root,sharedBaseImagesAndBuildCache:true,rawEvidence:'retained on generator until operator deletion'});
  // Pinned shared base images/build cache are deliberately retained.
}
async function checkRtt(s: HostState) {
  const target = s.role === 'app' ? s.dbAddress : s.appAddress;
  const raw = await command('ping',['-n','-c','20','-i','0.1','-W','2',target]);
  save(`${root}/rtt.txt`,raw);
  const values = /(?:rtt|round-trip)[^=]+=\s*([\d.]+)\/([\d.]+)\/([\d.]+)/.exec(raw);
  if (!values || !/\b0% packet loss/.test(raw) || (s.mode !== 'smoke' && Number(values[3])>1)) throw new Error('RTT must be <=1 ms with no loss');
}

async function build(s: HostState) {
  if(s.target==='local')throw new Error('Local measurement uses prepared images only');
  await clone(s);
  await docker(['build','--label',`dm-formal=${s.id}`,'--label',`${revisionLabel}=${s.sha}`,'-t',image(s),`${root}/source`],undefined,7200000);
  save(`${root}/image.json`,await docker(['image','inspect',image(s)]));
  if(s.overhead)await recordBuildToolchains();
  if (buildsBaseline(s)) await buildBaseline(s);
}

async function buildBaseline(s: HostState) {
  const patch=root+'/harness/load/pool-overhead-baseline.patch';
  await applyBaselinePatch(execute,root+'/source',patch,s.patchSha256);
  await docker(['build','--label',`dm-formal=${s.id}`,'--label',`${revisionLabel}=${s.sha}`,'-t',image(s,'B'),root+'/source'],undefined,7200000);
  save(root+'/overhead-images.json',{B:await docker(['image','inspect','--format','{{.Id}}',image(s,'B')]),C:await docker(['image','inspect','--format','{{.Id}}',image(s)])});
  await command('git',['-C',root+'/source','apply','--reverse',patch]);
}

async function stageLocalImages(s: HostState) {
  if(s.target!=='local')throw new Error('Image staging requires the local target');
  await clone(s);
  const baseline=s.localImages?.baseline;
  if(baseline) {
    if(baseline.revision!==s.sha) {
      const source=root+'/source';
      const readBaseline=(path:string)=>command('git',['-C',source,'show',baseline.revision+':'+path]);
      for(const path of ['.node-version','rust-toolchain.toml']) {
        if(await readBaseline(path)!==readFileSync(source+'/'+path,'utf8').trim())throw new Error('Baseline and candidate toolchain pins differ');
      }
      if(JSON.stringify(toolchainBases(await readBaseline('Dockerfile')))!==JSON.stringify(toolchainBases(readFileSync(source+'/Dockerfile','utf8'))))throw new Error('Baseline and candidate build toolchain images differ');
    }
    save(root+'/overhead-images.json',{B:image(s,'B'),C:image(s)});
  }
  if(s.overhead)await recordBuildToolchains();
}

async function ship(s: HostState, attempt: number) {
  const directory=`${root}/attempt-${attempt}`;
  if(s.target==='local') {
    const destination=s.localRoot+'/generator/attempt-'+attempt;mkdirSync(destination,{recursive:true,mode:0o700});
    for(const file of readdirSync(directory))await localCopy(execute,directory+'/'+file,destination+'/'+file,900000);
    if(s.role==='db')await command('gzip',['-f',destination+'/durable.jsonl'],900000);
    return;
  }
  if(s.role==='db') {
    await command('gzip',['-f',directory+'/durable.jsonl'],900000);
    await command('scp',['-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',directory+'/durable.jsonl.gz',s.generatorTarget+':'+directory+'/durable.jsonl.gz'],900000);
  }
  for(const file of readdirSync(directory).filter(file=>!file.startsWith('durable')))await command('scp',['-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',directory+'/'+file,s.generatorTarget+':'+directory+'/'+file],120000);
}

async function reduce(s: HostState, attempt: number) {
  const directory=`${root}/attempt-${attempt}`;
  requireHeadroom(root,directoryBytes(directory)+(s.mode==='smoke'||s.target==='local'?GiB:20*GiB));
  await command('gzip',['-df',directory+'/durable.jsonl.gz'],900000);
  if(s.pilot)await reportPilot(directory,s.ubuntuMachine?ubuntuRelative:undefined);else if(s.overhead)await reportOverheadArm(directory,execute,s.label);else {
    const report=await reportAttempt(directory,s.mode,s.target==='local'?command=>execute({...command,env:{...process.env,DM_FORMAL_TARGET:'local',...(s.ubuntuMachine?{DM_FORMAL_LABEL:ubuntuRelative}:{})}}):execute,s.scenario);
    if(s.target==='local') {
      save(directory+'/judgment.json',{...report,label:s.ubuntuMachine?ubuntuRelative:macRelative,acceptance:false});
      save(directory+'/judgment.md',readFileSync(directory+'/judgment.md','utf8').replace(/^NON-ACCEPTANCE/,s.ubuntuMachine?ubuntuRelative:macRelative));
    }
  }
  rmSync(directory+'/ledger-buckets',{recursive:true,force:true});
  await command('tar',['-czf',`${root}/raw-${attempt}.tgz.tmp`,'-C',directory,...readdirSync(directory).filter(file=>file!=='extended' && !file.startsWith('organization-'))],1800000);
  renameSync(`${root}/raw-${attempt}.tgz.tmp`,`${root}/raw-${attempt}.tgz`);
  const archive=`${root}/raw-${attempt}.tgz`;
  const hash=await fileHash(s,archive);
  save(directory+'/manifest.json',{reductionHost:s.generatorTarget,rawPath:archive,rawBytes:statSync(archive).size,sha256:hash.split(' ')[0],retention:s.ubuntuMachine?'Until operator deletes local raw evidence; raw download opt-in':'Until operator deletes VM; raw download opt-in'});
  await command('tar',['-czf',`${root}/summary-${attempt}.tgz`,'-C',directory,...['judgment.json','judgment.md','manifest.json','combined.json'].filter(file=>existsSync(directory+'/'+file))],120000);
  if(statSync(`${root}/summary-${attempt}.tgz`).size>summaryLimit)throw new Error('Summary exceeds 32 MiB transfer budget');
  rmSync(directory,{recursive:true,force:true});
}

async function retainRaw(s: HostState, attempt: number) {
  const directory=`${root}/attempt-${attempt}`,archive=`${root}/raw-${attempt}.tgz`;
  if(existsSync(directory) && !existsSync(archive)) {
    requireHeadroom(root,directoryBytes(directory)+GiB);
    await command('tar',['-czf',archive+'.tmp','-C',directory,'.'],1800000);
    renameSync(archive+'.tmp',archive);
    save(`${root}/raw-${attempt}-manifest.json`,{rawPath:archive,rawBytes:statSync(archive).size,sha256:(await fileHash(s,archive)).split(' ')[0],incompleteAttempt:true});
    rmSync(directory,{recursive:true,force:true});
  }
}

async function stopGenerators(s: HostState) {
  const ids=(await docker(['ps','-aq','--filter',`label=dm-formal=${s.id}`,...(s.target==='local'?['--filter',`name=${s.id}-k6-`]:[])])).split(/\s+/).filter(Boolean);
  if(ids.length)await docker(['rm','-f',...ids]);
}

async function prepareGenerator(s: HostState) {
  if(s.target!=='local')await docker(['pull',s.k6],undefined,600000);
  save(`${root}/k6-image.json`,await docker(['image','inspect',s.k6]));
}

async function startOverheadArm(s: HostState, attempt: number) {
  await docker(['rm','-f',`${s.id}-app-1`]);
  await launchApp(s,image(s,overheadOrder[attempt-1]),attempt);
}

async function restartApp(s: HostState,attempt:number) {
  await docker(['start',`${s.id}-app-1`]);
  if(s.ubuntuMachine)await verifyServer(s.id+'-app-1',root+`/placement-app-${attempt}.json`);
  await delay(5000);
}

async function main() {
  const s = state(), phase = process.argv[2], attempt = Number(process.argv[3]), epoch = Number(process.argv[4]);
  if(s.target==='local' && (localPlatform()==='linux' ? s.ubuntuMachine!==ubuntuMachine() : s.ubuntuMachine!==undefined))
    throw new Error('Local worker host mismatch');
  if (!/^dm-formal-[a-f0-9-]+$/.test(s.id)) throw new Error('Invalid run identity');
  // The outer executor (or GNU timeout on Linux) owns this group. Persist it before any command can start.
  const pidFile=`${root}/worker-${process.pid}.pid`;save(pidFile,String(currentGroup()));
  // Keep ownership records after exit for independent cleanup.
  switch(phase) {
    case 'preflight': console.log(JSON.stringify(await preflight(s))); break;
    case 'rtt': return checkRtt(s);
    case 'build': return build(s);
    case 'stage-local-images': return stageLocalImages(s);
    case 'stop-generators': return stopGenerators(s);
    case 'prepare-generator': return prepareGenerator(s);
    case 'database': await database(s); break;
    case 'app': await app(s); break;
    case 'seed': await seed(s); break;
    case 'snapshot': return snapshot(s);
    case 'stop-workers': await stopRecordedGroups(root); break;
    case 'stop-copy': await removeCopy(execute,`${s.id}-copy-${attempt}`); break;
    case 'ship': return ship(s,attempt);
    case 'overhead-arm': return startOverheadArm(s,attempt);
    case 'reduce': return reduce(s,attempt);
    case 'restore': await restore(s,attempt); break;
    case 'retain-raw': return retainRaw(s,attempt);
    case 'stop-app': await docker(['stop','--time','75',`${s.id}-app-1`]); break;
    case 'start-app': return restartApp(s,attempt);
    case 'observe': await observe(s,attempt,epoch); break;
    case 'generators': await generators(s,attempt,epoch); break;
    case 'durable': await durable(s,attempt); break;
    case 'cleanup': await cleanup(s); break;
    case 'erase': rmSync(root,{recursive:true,force:true}); break;
    default: throw new Error('Unknown phase');
  }
}
const workerSteps = new Set([
  'preflight','rtt','build','stage-local-images','stop-generators','prepare-generator','database','app','seed','snapshot','stop-workers',
  'stop-copy','ship','overhead-arm','reduce','restore','retain-raw','stop-app','start-app','observe',
  'generators','durable','cleanup','erase',
]);
export async function runWorkerStep(step:string|undefined,attempt:number,run:()=>Promise<void>,write=workerLog) {
  try {await run();}
  catch(error) {
    writeDiagnostic(write,{event:'worker-failure',step:step&&workerSteps.has(step)?step:'unknown',
      attempt:Number.isSafeInteger(attempt)&&attempt>=0?attempt:null,workerExitCode:1,...failureDetails(error)});
    throw error;
  }
}
if (process.argv[1] === import.meta.filename) runWorkerStep(process.argv[2],Number(process.argv[3]),main)
  .catch(() => { process.exitCode=1; });

async function containerIdentity(name:string) {
  const c=JSON.parse(await docker(['inspect',name]))[0];
  if(!c.State.Running || c.RestartCount!==0)throw new Error('Container stopped or restarted');
  return {id:c.Id,startedAt:c.State.StartedAt,restarts:c.RestartCount};
}
async function observePlacement(s:HostState,directory:string,when:'before'|'after') {
  const service=await verifyServer(`${s.id}-${s.role}-1`,`${directory}/placement-${s.role}-${when}.json`);
  const proxy=s.role==='app'?await verifyServer(s.id+'-caddy',`${directory}/placement-caddy-${when}.json`):undefined;
  return {service,...(proxy?{proxy}:{})};
}
async function observation(s:HostState,placement?:Awaited<ReturnType<typeof observePlacement>>) {
  const name=`${s.id}-${s.role}-1`,c=JSON.parse(await docker(['inspect',name]))[0];
  return {proxy:s.role==='app'?await containerIdentity(s.id+'-caddy'):undefined,identity:await containerIdentity(name),image:c.Image,sha:JSON.parse(readFileSync(root+'/source-toolchains.json','utf8')).sha,
    revision:c.Config.Labels?.[revisionLabel],...(placement?{placement}:{}),
    host:s.target==='local'?localHostIdentity(localPlatform()):{machine:await command('cat',['/etc/machine-id']),kernel:await command('uname',['-a']),cpu:JSON.parse(await command('lscpu',['-J'])).lscpu.filter((row:{field:string})=>!row.field.includes('MHz')),memory:await command('sh',['-c',"sed -n '/^MemTotal:/p' /proc/meminfo"])},
    limits:{cpu:c.HostConfig.NanoCpus,memory:c.HostConfig.Memory,swap:c.HostConfig.MemorySwap,cpuset:c.HostConfig.CpusetCpus,ulimits:c.HostConfig.Ulimits,envSha256:createHash('sha256').update(JSON.stringify(c.Config.Env)).digest('hex'),command:c.Config.Cmd},
    toolchains:{node:await command('node',['--version']),docker:await docker(['version','--format','{{json .}}']),source:JSON.parse(readFileSync(root+'/source-toolchains.json','utf8'))}};
}
async function generatorObservation(s:HostState) {
  return {host:s.target==='local'?localHostIdentity(localPlatform()):await command('cat',['/etc/machine-id']),node:await command('node',['--version']),docker:await docker(['version','--format','{{json .}}']),k6:await docker(['image','inspect','--format','{{.Id}}',s.k6])};
}
async function recordBuildToolchains() {
  const path=root+'/source-toolchains.json',record=JSON.parse(readFileSync(path,'utf8'));
  const versions:Record<string,string>={};
  for(const {kind,pin} of toolchainBases(record.dockerfile)) {
    const commands=kind==='rust'?['rustc','cargo']:['node','npm'];
    for(const command of commands)versions[command]=await docker(['run','--rm','--network','none',pin,command,'--version'],undefined,600000);
    versions[kind+'Image']=await docker(['image','inspect','--format','{{.Id}}',pin]);
  }
  save(path,{...record,build:versions});
}

async function fileHash(s:HostState,path:string) {
  if(s.target!=='local')return command('sha256sum',[path],600000);
  return sha256File(path);
}
