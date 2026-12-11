import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { reportOverheadArm } from './dms-formal-overhead-results.ts';
import { overheadClasses } from './dms-formal-overhead.ts';
import { waitEdges, occupancyEdges } from './dms-formal-pool.ts';
import { poolLayoutManifest } from './dms-formal-pool-layout.ts';
import { scaledLoad } from './dms-formal-local.ts';
import { ubuntuGeneratorAddress } from './dms-formal-network.ts';
import { ubuntuRelative } from './dms-formal-platform.ts';
import { placementFixture, temporary } from './dms-formal-run-fixture.ts';
import { rehearsalLabel } from './dms-formal-rehearsal.ts';
const from=1800000000000,to=from+300000,sha='a'.repeat(40),image='sha256:'+'c'.repeat(64);

for (const marker of [{ formalRehearsal: true }, { label: rehearsalLabel }]) {
  test('overhead reduction rejects a rehearsal context with ' + Object.keys(marker)[0], async t => {
    const directory = temporary(t);
    writeFileSync(directory + '/overhead-context.json', JSON.stringify({
      ...marker, acceptance: false, window: { from, to }, epoch: from - 600_000,
    }));
    const exec = t.mock.fn(async () => ({ code: 0, stdout: '' }));
    const report = await reportOverheadArm(directory, exec);
    assert.deepEqual(report.reasons, ['Rehearsal is never comparison evidence']);
    assert.deepEqual(report.metrics, {});
    assert.equal(exec.mock.callCount(), 0);
  });
}

for(const arm of ['B','C'])
for(const fault of [...['app','db','generator'].flatMap(role=>['empty','short','directory','symlink','missing','manifest-missing','manifest-incomplete','manifest-bytes'].map(kind=>role+'-'+kind)),'none','app-log','db-log','generator-log','generator-config','generator-restart','resources','coverage','pool_stats','restart','start-time','errors','dropped','snapshot','offered','toolchains','sha','image','class','ubuntu-none','ubuntu-caddy','ubuntu-k6','ubuntu-copy',...(arm==='C'?['layout-missing','layout-invalid','layout-mismatch']:[])])test('overhead reduction evidence: '+arm+' '+fault,async t=>{
  const directory=mkdtempSync(tmpdir()+'/overhead-results-');t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const save=(name:string,value:unknown)=>writeFileSync(directory+'/'+name,JSON.stringify(value));
  const ubuntu=fault.startsWith('ubuntu-'), host={machine:'f'.repeat(64),kernel:'linux test x64'};
  for(const role of ['app','db']) {
    const id=ubuntu?(role==='app'?'a':'b').repeat(64):'app', proxy='c'.repeat(64);
    const before={host:ubuntu?host:'machine',limits:{cpu:8,memory:4},toolchains:{node:'26.13.0',rust:'1.99.0',source:{sha}},sha,revision:sha,image,identity:{id,startedAt:'same',restarts:0},
      ...(ubuntu?{placement:{service:placementFixture('server',id),...(role==='app'?{proxy:placementFixture('server',proxy)}:{})},
        ...(role==='app'?{proxy:{id:proxy}}:{})}:{})};
    const after=structuredClone(before);
    if(fault==='ubuntu-caddy' && after.placement?.proxy)after.placement.proxy.process=[0,7,8,15];
    if(fault==='start-time')after.identity.startedAt='changed';
    if(fault==='toolchains')after.toolchains.node='changed';
    save('overhead-observation-'+role+'.json',{before:{...before,sha:fault==='sha'?'wrong':sha,image:fault==='image'?'wrong':image},after:{...after,sha:fault==='sha'?'wrong':sha,image:fault==='image'?'wrong':image}});
    if(fault!=='resources')writeFileSync(directory+'/resources-'+role+'.jsonl',Array.from({length:fault==='coverage'?296:300},(_,i)=>JSON.stringify({at:from+i*1000,intervalMs:1000,cpu:1,rssKiB:100,identity:{id:'app',startedAt:fault==='restart'&&i===150?'changed':'same',restarts:0}})).join('\n'));
  }
  const epoch=from-600000;
  const configurations=Array.from({length:11},(_,i)=>({DM_FORMAL:'1',DM_FORMAL_SCENARIO:'main',DM_EPOCH:String(epoch),DM_SECONDS:'605',DM_SEND_START:'300',DM_CONNECT_INTERVAL_MS:'30000',DM_SOCKETS:'1000',DM_SENDERS:'200',DM_RATE:i===10?'0':'200',DM_OPEN_RATE:i===10?'0':'2',DM_BROWSE_RATE:i===10?'100':'0',DM_BROWSER_ONLY:i===10?'1':'0',DM_LEDGER:'1',DM_SMOKE:'0'}));
  if(ubuntu)configurations.forEach(config=>Object.assign(config,{DM_FORMAL_LABEL:ubuntuRelative,BASE_URL:'https://'+ubuntuGeneratorAddress,DM_LOAD_SCALE:'1/1'}));
  if(fault==='generator-config')configurations[0]!.DM_RATE='199';
  const generator={k6:'k6',...(ubuntu?{host}:{})};
  save('overhead-context.json',{epoch,generatorBefore:generator,generatorAfter:generator,arm,sha,patchSha256:'a'.repeat(64),expectedImage:image,window:{from,to},generator:{host:ubuntu?host:'gen',configurations},toolchains:{node:'26.13.0',sha},
    ...(ubuntu?{label:ubuntuRelative,target:'local',ubuntuMachine:host.machine,loadScale:'1/1',load:scaledLoad('1/1')}:{})});
  if (arm === 'C' && fault !== 'layout-missing') {
    save(poolLayoutManifest, {poolLayout:fault==='layout-invalid'?'auto':fault==='layout-mismatch'?'split':'single'});
  }
  save('overhead-restore.json',{snapshot:'snapshot',expectedSnapshot:fault==='snapshot'?'different':'snapshot',
    ...(ubuntu?{placement:{space:placementFixture('server'),...(fault==='ubuntu-copy'?{}:{copy:placementFixture('server')})}}:{})});
  const log=(role:string,path:string,manifest:string,content:string)=>{
    const matches=(kind:string)=>fault===role+'-'+kind;
    if(!matches('manifest-missing'))save(manifest,{bytes:matches('manifest-bytes')?0:Buffer.byteLength(content),complete:!matches('manifest-incomplete') && fault!==role+'-log',startedAt:from-1000,endedAt:to+1000});
    if(matches('missing') || (role==='generator' && fault==='generator-log'))return;
    if(matches('directory'))mkdirSync(directory+'/'+path);
    else if(matches('symlink')){writeFileSync(directory+'/'+path+'.target',content);symlinkSync(directory+'/'+path+'.target',directory+'/'+path);}
    else writeFileSync(directory+'/'+path,matches('empty')?'':matches('short')?content.slice(0,-1):content);
  };
  log('db','db.log','db-log-retention.json','database log\n');
  const pool=Array.from({length:301},(_,i)=>({timestamp:new Date(from+i*1000).toISOString(),fields:{event:'pool_stats',version:1,coverage:'application_after_connect',uncovered_paths:'startup_connect,migration_commands',interval_ms:1000,sample_sequence:i+1,sample_elapsed_ms:1000,in_use:1,idle:31,waiting:0,...Object.fromEntries(['success','timeout','closed','io','database','other','cancelled'].map(key=>['acquire_'+key,key==='success'?i*100:0])),...Object.fromEntries(waitEdges.map(edge=>['wait_le_'+edge+'_us',i*100])),wait_count:i*100,...Object.fromEntries(occupancyEdges.map(edge=>['occupancy_le_'+edge,edge>=1?i+1:0])),occupancy_count:i+1}}));
  log('app','app.log','app-log-retention.json',fault==='pool_stats'?'{}':arm==='B'?'baseline log\n':pool.map(r=>JSON.stringify(r)).join('\n'));
  save('exits.json',Array.from({length:11},(_,shard)=>({shard,code:0})));
  for(let shard=0;shard<11;shard++) {
    mkdirSync(directory+'/shard-'+shard);
    const id=shard.toString(16).repeat(64);
    save(`shard-${shard}/container.json`,{startedAt:epoch-1000,createdAt:epoch-2000,restarts:fault==='generator-restart'?1:0,exit:0,image:'k6',limits:{cpu:0,memory:0},...(ubuntu?{id}:{})});
    if(ubuntu && !(fault==='ubuntu-k6' && shard===10))save(`shard-${shard}/placement.json`,placementFixture('client',id));
    log('generator',`shard-${shard}/run.log`,`shard-${shard}/run.log-retention.json`,'ledger');
    writeFileSync(directory+'/shard-'+shard+'/metrics.json','');
    save(`shard-${shard}/summary.json`,{state:{testRunDurationMs:1000000},metrics:{dm_errors:{values:{count:fault==='errors'?1:0}},dropped_iterations:{values:{count:fault==='dropped'?1:0}},iterations:{values:{count:1}}},...(ubuntu?{label:ubuntuRelative}:{})});
  }
  const result=await reportOverheadArm(directory,async command=>{
    const dir=command.args.at(-1)!;
    const latencies=Object.fromEntries(Object.values(overheadClasses).map(([,key])=>[key,{samples:100,p95:1,p99:2}]));
    if(fault==='class')delete latencies['dm_latency_ms:renew'];
    const offeredWork={bucketMs:60000,buckets:Array.from({length:5},(_,i)=>({from:from+i*60000,to:from+(i+1)*60000,offered:{send:fault==='offered'?11998:12000,resolve:60,create:30,renew:30,first:3000,deep:3000},rounds:Array.from({length:1000},(_,member)=>[0,30000].map(offset=>({member,at:from+i*60000+offset,retained:member%2?50:0,lanes:['delta','coverage','browse','recovery',member%2?'held':'recovery']}))).flat()}))};
    writeFileSync(dir+'/combined.json',JSON.stringify({latencies,peakConnections:1000,fullIntervals:[{start:from,end:to}],offeredWork}));return {code:0,stdout:''};
  },ubuntu?ubuntuRelative:undefined);
  if(fault==='none' || (arm==='B' && fault==='pool_stats')) {
    const saved=JSON.parse(readFileSync(directory+'/judgment.json','utf8'));
    assert.equal(saved.workload.length,11);
    assert.deepEqual(saved.workload[0],{shard:0,peakConnections:1000,offered:{send:60000,resolve:300,create:150,renew:150,first:15000,deep:15000},errors:0,dropped:0});
    if(arm==='C') {
      assert.equal(saved.pool.window.acquisitions,30_000);
      assert.equal(saved.pool.evidence['pool.p95'],.1);
      assert.equal(saved.pool.evidence['pool.p99'],.1);
      assert.equal(saved.pool.evidence['pool.activeP95'],1);
      assert.equal(saved.pool.evidence['pool.peak'],1);
      assert.equal(saved.pool.evidence['pool.timeouts'],0);
    } else assert.equal(saved.pool,undefined);
  }
  if(fault==='ubuntu-none') {
    assert.deepEqual(result.reasons,[]);
    const placement=result.conditions.placement;
    assert.deepEqual(Object.keys(placement as object),['app','db','caddy','generators','restore']);
    assert.doesNotMatch(JSON.stringify(placement),/docker-.*\.scope/);
  }
  else if(ubuntu){assert.equal(result.infrastructureFailure,true);assert.match(result.reasons.join(),/Ubuntu .*placement evidence/);}
  else if(fault==='none' || (arm==='B' && fault==='pool_stats')){assert.deepEqual(result.reasons,[]);assert.equal(result.metrics['send.p95'],1);assert.equal(result.samples.send,1000);}
  else if(fault.startsWith('layout-')) assert.deepEqual(result.reasons,[fault==='layout-mismatch'
    ? 'send_preflight, send_admitted: Missing pool_stats lines' : 'Missing or invalid expected pool layout']);
  else {assert.ok(result.reasons.length,fault);if(/^(app|db|generator)-(empty|short|directory|symlink|missing|manifest-)/.test(fault))assert.match(result.reasons.join('; '),/log|ENOENT/i);}
});
