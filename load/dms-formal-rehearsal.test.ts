import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { busyShare } from './dms-formal-client-cpu.ts';
import { execute } from './dms-formal-exec.ts';
import { overheadOrder } from './dms-formal-overhead.ts';
import { rawRehearsalSuffix } from './dms-formal-rehearsal-artifacts.ts';
import { rehearsalLabel } from './dms-formal-rehearsal.ts';
import { run, type Runtime } from './dms-formal-run.ts';
import { seedRunFixture } from './dms-formal-seed-test-fixture.ts';
import { GiB } from './dms-formal-storage.ts';
import { overheadTiming, rehearsalCoreSeconds, shortSchedule } from './dms-formal-timing.ts';
import { sets796 } from './harness-core/frequency-layout.ts';

function mockAnonymousVolumes(runtime:Runtime, events:string[], after?:string) {
  const exec=runtime.exec, existing='a'.repeat(64);
  let calls=0;
  runtime.exec=async command=>{
    if(command.program!=='docker' || command.args[0]!=='volume')return exec(command);
    assert.deepEqual(command.args,['volume','ls','-q','--filter','label=com.docker.volume.anonymous']);
    events.push('list anonymous volumes');
    if(calls++===0)return {code:0,stdout:existing+'\n'};
    if(after===undefined)return {code:1,stdout:''};
    return {code:0,stdout:existing+'\n'+after};
  };
}

for(const busy of [70,71])test('formal rehearsal stops between arms unless client CPU passes at '+busy+'%',async t=>{
  const {config,runtime,events,json,output}=seedRunFixture(t,{rehearsal:true,busy});
  mockAnonymousVolumes(runtime,events,'');
  if(busy>70)await assert.rejects(run(config,runtime),/client CPU gate failed/);
  else assert.equal((await run(config,runtime)).infrastructureFailure,false);
  assert.deepEqual(events.filter(event=>['inspect C','inspect B','seed','snapshot','restore','switch B','switch C'].includes(event)),
    ['inspect C','inspect B','seed','snapshot','restore','switch B',...(busy===70?['restore','switch C']:[])]);
  assert.equal(existsSync(output+'/overhead-comparison.json'),false);
  const summary=json('summary.json');
  assert.equal(summary.attempts.length,busy===70?2:1);
  assert.equal(summary.status,'NOT EVALUATED');
  assert.equal(summary.reason,'rehearsal');
  for(const [i,attempt] of summary.attempts.entries()) {
    assert.equal(attempt.arm,overheadOrder[i]);
    assert.equal(attempt.clientCpu.withinLimit,busy===70);
    assert.equal(attempt.clientCpu.mean,busy/100);
    assert.equal(attempt.label,rehearsalLabel);
    assert.equal(attempt.acceptance,false);
    const schedule=json(`attempt-${i+1}/schedule.json`);
    const expected=shortSchedule(schedule.epoch-15_000,30);
    assert.equal(schedule.until,expected.until);
    assert.equal(json(`attempt-${i+1}/client-cpu.json`).from,expected.from);
    assert.equal(json(`attempt-${i+1}/client-cpu.json`).to,expected.to);
  }
  assert.deepEqual(overheadTiming(true,30),{ramp:15,warm:15,core:30,seconds:50});
  for(const file of readdirSync(output,{recursive:true,encoding:'utf8',withFileTypes:true}).filter(entry=>entry.isFile())) {
    const path=resolve(file.parentPath,file.name);
    if(file.name.endsWith('.json')) {
      const record=JSON.parse(readFileSync(path,'utf8'));
      assert.equal(record.label,rehearsalLabel,path);
      assert.equal(record.acceptance,false,path);
    } else if(file.name.endsWith('.tgz')) {
      const member=await execute({program:'tar',args:['-xOzf',path,'rehearsal.json']});
      assert.equal(member.code,0,path);
      assert.equal(JSON.parse(member.stdout).label,rehearsalLabel,path);
      assert.equal(JSON.parse(member.stdout).acceptance,false,path);
    } else if(file.name==='client-cpu.jsonl') {
      assert.equal(JSON.parse(readFileSync(path,'utf8')).label,rehearsalLabel,path);
    } else assert.ok(file.name.endsWith(rawRehearsalSuffix),path);
  }
  assert.equal(json('cleanup.json').records.length,3);
  assert.equal(json('cleanup-volumes.json').ok,true);
  assert.deepEqual(json('cleanup-volumes.json').remaining,[]);
  assert.ok(events.indexOf('list anonymous volumes')<events.indexOf('preflight'));
  assert.deepEqual(events.filter(event=>event==='cleanup'||event==='list anonymous volumes'),
    ['list anonymous volumes','cleanup','cleanup','cleanup','list anonymous volumes']);
});

test('formal rehearsal rejects a new anonymous volume after all three roles clean up',async t=>{
  const {config,runtime,events,json,output}=seedRunFixture(t,{rehearsal:true});
  const leftover='b'.repeat(64);
  mockAnonymousVolumes(runtime,events,leftover+'\n');
  await assert.rejects(run(config,runtime),/Docker volume cleanup incomplete/);
  assert.deepEqual(json('cleanup.json').records.map((row:{ok:boolean})=>row.ok),[true,true,true]);
  assert.equal(json('cleanup-volumes.json').ok,false);
  assert.deepEqual(json('cleanup-volumes.json').remaining,[leftover]);
  assert.equal(json('status.json').phase,'failed');
  assert.equal(existsSync(resolve(output,'../runs/HOST-BUSY')),true);
});

test('formal rehearsal treats an unreadable final volume inventory as failed cleanup',async t=>{
  const {config,runtime,events,json,output}=seedRunFixture(t,{rehearsal:true});
  mockAnonymousVolumes(runtime,events);
  await assert.rejects(run(config,runtime),/Docker volume cleanup incomplete/);
  assert.equal(json('cleanup-volumes.json').ok,false);
  assert.equal(json('cleanup-volumes.json').reason,'Anonymous volume inventory unavailable');
  assert.equal(existsSync(resolve(output,'../runs/HOST-BUSY')),true);
});

test('formal rehearsal uses the regular shared start-space floor before image or host setup', async t => {
  const {config,runtime,events,output}=seedRunFixture(t,{rehearsal:true});
  runtime.startSpace!.freeBytes=()=>299*GiB;
  await assert.rejects(run(config,runtime),{requiredBytes:300*GiB,observedBytes:299*GiB});
  assert.deepEqual(events,[]);
  assert.equal(existsSync(output),false);
});

test('formal rehearsal marks an empty raw CPU log after tick 0 fails', async t => {
  const { config, runtime, events, json, output } = seedRunFixture(t, { rehearsal: true });
  runtime.sampleClientCpu = path => {
    writeFileSync(path, '');
    return () => { throw new Error('CPU tick 0 failed'); };
  };
  await assert.rejects(run(config, runtime), /client CPU gate failed/);
  assert.deepEqual(events.filter(event => event.startsWith('switch ')), ['switch B']);
  const receipt = json('attempt-1/client-cpu.json');
  assert.equal(receipt.error, 'CPU tick 0 failed');
  assert.equal(receipt.withinLimit, false);
  assert.equal(receipt.label, rehearsalLabel);
  assert.equal(receipt.acceptance, false);
  const raw = output + '/attempt-1/client-cpu.jsonl';
  assert.equal(existsSync(raw), false);
  assert.equal(statSync(raw + rawRehearsalSuffix).size, 0);
});

const coreStart = 1_800_000_000_000;
const core = { from: coreStart, to: coreStart + rehearsalCoreSeconds * 1000 };

function cpuSamples(deltas = (_tick: number) => [70, 0, 0, 30, 0, 0, 0, 0]) {
  let counts = Array<number>(deltas(1).length).fill(0);
  return Array.from({ length: rehearsalCoreSeconds + 2 }, (_, tick) => {
    if (tick > 0) counts = counts.map((value, field) => value + deltas(tick)[field]);
    return {
      tick, mono: tick * 1000, wall: coreStart + tick * 1000,
      counters: sets796.client.map(() => [...counts]),
    };
  });
}

test('busyShare weights the partially overlapping samples at both core edges', () => {
  const samples = cpuSamples(tick => {
    const busy = tick === 1 ? 80 : tick === rehearsalCoreSeconds + 1 ? 40 : 0;
    return [busy, 0, 0, 100 - busy, 0, 0, 0, 0];
  });
  const result = busyShare(samples, { from: core.from + 750, to: core.to + 750 });
  // The first and last intervals contribute 20 and 30 busy ticks out of 3,000 total.
  assert.deepEqual(result.shares, sets796.client.map(() => 1 / 60));
  assert.equal(result.mean, 0.016666666667);
  assert.equal(result.withinLimit, true);
});

test('busyShare rejects a missing tick even when the timestamps remain regular', () => {
  const samples = cpuSamples();
  for (const row of samples.slice(10)) row.tick++;
  assert.throws(() => busyShare(samples, core), /Missing CPU sample/);
});

test('busyShare tolerates 100 ms of wall-clock skew and rejects a larger jump', () => {
  const samples = cpuSamples();
  for (const row of samples.slice(10)) row.wall += 100;
  assert.equal(busyShare(samples, core).mean, 0.7);
  for (const row of samples.slice(10)) row.wall++;
  assert.throws(() => busyShare(samples, core), /unstable wall clock/);
});

test('busyShare rejects a counter decrease on one client CPU', () => {
  const samples = cpuSamples();
  samples[10].counters[0][0] = samples[9].counters[0][0] - 1;
  assert.throws(() => busyShare(samples, core), /Invalid client CPU counters/);
});

test('busyShare counts iowait as idle and avoids double counting guest time', () => {
  const samples = cpuSamples(() => [30, 20, 0, 10, 40, 0, 0, 0, 20, 10]);
  const result = busyShare(samples, core);
  assert.deepEqual(result.shares, sets796.client.map(() => 0.5));
  assert.equal(result.mean, 0.5);
});
