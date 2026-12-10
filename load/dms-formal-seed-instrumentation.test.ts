import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { run } from './dms-formal-run.ts';
import { temporary } from './dms-formal-run-fixture.ts';
import { artifactNames, seedRunFixture, seedStop } from './dms-formal-seed-test-fixture.ts';

test('formal pool overhead collects seed evidence before the snapshot, restores and measured arms', async t => {
  const { config, runtime, events, json, assertCollection } = seedRunFixture(t);
  const result = await run(config, runtime);
  assertCollection();
  assert.deepEqual(json('metadata.json').seedInstrumentation.collectionFailures, []);
  assert.equal(events.filter(event => event === 'snapshot').length, 1);
  assert.equal(events.filter(event => event === 'restore').length, 6);
  assert.equal(json('overhead-comparison.json').status, 'PASS');
  assert.equal(result.infrastructureFailure, false);
});

test('a formal seed stop collects evidence before cleanup and preserves the seed failure', async t => {
  const { config, runtime, events, json, assertCollection, seedStop: retainedStop } = seedRunFixture(t, { stop: true });
  await assert.rejects(run(config, runtime), /sh failed \(exit 1\)/);
  assertCollection();
  assert.deepEqual(retainedStop(), seedStop);
  assert.deepEqual(json('metadata.json').seedInstrumentation.collectionFailures, []);
  assert.ok(!events.some(event => ['snapshot', 'restore', 'overhead-arm'].includes(event)));
  assert.equal(json('summary.json').status, 'NOT EVALUATED');
  assert.equal(json('summary.json').infrastructureFailure, true);
  assert.equal(json('status.json').outcome, 'infrastructure-failed');
});

test('an interrupted formal seed stops its samplers and saves its DB log before cleanup', async t => {
  const { config, runtime, events, json } = seedRunFixture(t, { interrupt: true });
  await assert.rejects(run(config, runtime), /sh failed \(exit 1\)/);
  assert.equal(events.filter(event => event === 'stop samplers').length, 1);
  assert.ok(events.indexOf('seed ended') < events.indexOf('stop samplers'));
  assert.ok(events.indexOf('end db log') > events.indexOf('stop samplers'));
  assert.ok(events.indexOf('end db log') < events.indexOf('cleanup'));
  assert.deepEqual(json('metadata.json').seedInstrumentation.collectionFailures, ['host.log: failed']);
  assert.ok(!events.some(event => ['snapshot', 'restore', 'overhead-arm'].includes(event)));
});

test('a partial collector startup stops the started samplers and the formal run continues', async t => {
  const { config, runtime, events, json } = seedRunFixture(t, { startupFailure: true });
  const result = await run(config, runtime);
  assert.deepEqual(events.filter(event => /^(?:start |seed ended|stop samplers|end (?:kernel|postgres)|snapshot$)/.test(event)),
    ['start kernel', 'start postgres', 'seed ended', 'stop samplers', 'end kernel', 'end postgres', 'snapshot']);
  const { collection, collectionFailures } = json('metadata.json').seedInstrumentation;
  assert.deepEqual(collection.samplers.failures, []);
  assert.deepEqual(collectionFailures, ['Seed instrumentation startup failed', 'host-samples.jsonl', 'docker-vm: failed']);
  assert.deepEqual(json('seed-instrumentation-failure.json').collectionFailures, collectionFailures);
  assert.equal(result.attempts.length, 6);
  assert.equal(result.infrastructureFailure, false);
  assert.equal(json('overhead-comparison.json').status, 'PASS');
});

test('SIGINT during formal seed collection prevents snapshot and cleans all roles', async t => {
  const { config, runtime, events, json } = seedRunFixture(t, { interruptDuringCollection: true });
  await assert.rejects(run(config, runtime), /^Error: Interrupted$/);
  assert.ok(events.indexOf('seed ended') < events.indexOf('mark db log'));
  assert.ok(events.indexOf('mark db log') < events.indexOf('end db log'));
  assert.ok(events.indexOf('end db log') < events.indexOf('cleanup'));
  assert.equal(events.filter(event => event === 'cleanup').length, 3);
  assert.ok(!events.some(event => ['snapshot', 'restore', 'overhead-arm'].includes(event)));
  assert.equal(json('metadata.json').seedInstrumentation.collection.dbLogStream.status, 'complete');
  assert.equal(json('status.json').outcome, 'infrastructure-failed');
});

test('a seed collection failure leaves the formal comparison and run status identical', async t => {
  const complete = seedRunFixture(t), failed = seedRunFixture(t, { collectionFailure: true });
  assert.deepEqual(await run(failed.config, failed.runtime), await run(complete.config, complete.runtime));
  failed.assertCollection();
  for (const path of ['summary.json', 'overhead-comparison.json']) assert.deepEqual(failed.json(path), complete.json(path));
  const outcome = (f: typeof failed) => {
    const { phase, operation, outcome, attempt, lastError } = f.json('status.json');
    return { phase, operation, outcome, attempt, lastError };
  };
  assert.deepEqual(outcome(failed), outcome(complete));
  assert.deepEqual(failed.json('metadata.json').seedInstrumentation.collectionFailures, ['host.log: failed']);
  assert.deepEqual(failed.json('seed-instrumentation-failure.json').collectionFailures, ['host.log: failed']);
});

test('a pool-overhead pilot collects seed evidence before timing on the fresh fixture', async t => {
  const { config, runtime, events, json, assertCollection, workerState } = seedRunFixture(t, { pilot: true });
  const result = await run(config, runtime);
  assertCollection();
  assert.deepEqual(json('metadata.json').seedInstrumentation.collectionFailures, []);
  assert.equal(workerState().seedInstrumentation, true, 'the seed worker skips its inline snapshot');
  assert.ok(!events.some(event => ['snapshot', 'restore', 'overhead-arm'].includes(event)));
  for (const operation of ['start-app', 'observe', 'generators']) {
    assert.ok(events.indexOf(operation) > events.indexOf('host log'), operation);
  }
  assert.equal(result.attempts.length, 1);
  assert.equal(result.infrastructureFailure, false);
  assert.equal(json('pilot.json').sustained, true);
});

for (const collectionFailure of [false, true]) test(`a pilot seed stop retains ${collectionFailure ? 'a collection failure record' : 'complete evidence'} and ends the run`, async t => {
  const { config, runtime, events, json, assertCollection, output } = seedRunFixture(t, { pilot: true, stop: true, collectionFailure });
  await assert.rejects(run(config, runtime), /sh failed \(exit 1\)/);
  assertCollection();
  const failures = collectionFailure ? ['host.log: failed'] : [];
  assert.deepEqual(json('metadata.json').seedInstrumentation.collectionFailures, failures);
  if (collectionFailure) assert.deepEqual(json('seed-instrumentation-failure.json').collectionFailures, failures);
  else assert.equal(existsSync(output + '/seed-instrumentation-failure.json'), false);
  assert.equal(events.filter(event => event === 'seed').length, 1);
  assert.ok(!events.some(event => ['snapshot', 'restore', 'observe', 'generators'].includes(event)));
  assert.equal(existsSync(output + '/pilot.json'), false);
  const summary = json('summary.json');
  assert.equal(summary.status, 'NOT EVALUATED');
  assert.equal(summary.infrastructureFailure, true);
  assert.deepEqual(summary.attempts, []);
  assert.equal(json('status.json').outcome, 'infrastructure-failed');
});

test('SIGINT during a pilot seed lets the collectors finish before cleanup', async t => {
  const { config, runtime, events, json } = seedRunFixture(t, { pilot: true, interrupt: true });
  await assert.rejects(run(config, runtime), /sh failed \(exit 1\)/);
  assert.ok(events.indexOf('stop samplers') > events.indexOf('seed ended'));
  assert.ok(events.indexOf('end db log') > events.indexOf('stop samplers'));
  assert.ok(events.indexOf('cleanup') > events.indexOf('end db log'));
  assert.equal(json('metadata.json').seedInstrumentation.collection.dbLogStream.status, 'complete');
  assert.equal(json('status.json').outcome, 'infrastructure-failed');
  assert.ok(!events.some(event => ['snapshot', 'restore', 'observe', 'generators'].includes(event)));
});

test('smoke runs without seed instrumentation', async t => {
  const { config, runtime, events, json, output } = seedRunFixture(t, { smoke: true });
  assert.equal((await run(config, runtime)).attempts.length, 1);
  assert.ok(events.includes('seed'));
  assert.ok(!events.some(event => /^(?:start |stop samplers|iostat|vm_stat|host log|snapshot)/.test(event)));
  assert.equal(json('metadata.json').seedInstrumentation, undefined);
  for (const file of artifactNames) assert.equal(existsSync(output + '/formal/' + file), false);
});

test('native Ubuntu seed collection uses the system journal and has no Desktop VM stream', async t => {
  const { seedInstrumentation }=await import('./dms-formal-seed-instrumentation.ts');
  const path=temporary(t);
  const commands:string[]=[];
  const collectors=seedInstrumentation({
    exec:async ({program})=>{
      commands.push(program);
      return {code:0,stdout:program==='journalctl'?'dockerd: ready':'2026-11-30T00:00:00Z PostgreSQL init process complete'};
    },
    container:'db',directory:path+'/formal',rawDirectory:path+'/raw',local:true,ubuntu:true,baseline:true,
    secrets:[],signal:new AbortController().signal,collectionEnd:()=>Infinity,hostLogTimeout:()=>600_000,
  });
  collectors.start();
  const result=await collectors.collect(200000,300000);
  assert.deepEqual(result.collectionFailures,[]);
  assert.equal(result.vmLogs.status,'unavailable');
  assert.equal(result.hostLog.status,'complete');
  assert.deepEqual(commands,['sh','journalctl']);
  assert.equal(existsSync(path+'/formal/docker-vm'),false);
});
