import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Config } from './dms-formal-config.ts';
import { execute } from './dms-formal-exec.ts';
import { baselinePatchLabel } from './dms-formal-images.ts';
import { overheadClasses, overheadConditionKeys, overheadMetrics, overheadOrder } from './dms-formal-overhead.ts';
import { run, type Runtime } from './dms-formal-run.ts';
import { checkout, inspectImage, temporary, testImage } from './dms-formal-run-fixture.ts';
import { GiB } from './dms-formal-storage.ts';
import { kernelFiles, snapshotsPerSession, stopFile } from './dms-formal-seed-samplers.ts';

const patchSha256 = createHash('sha256').update(readFileSync(checkout + '/load/pool-overhead-baseline.patch')).digest('hex');
const baseline = { ...testImage, imageId: 'sha256:' + '2'.repeat(64) };
const prefix = '2026-11-30T00:00:00.000000000Z 2026-11-30 00:00:00.000 UTC [42] ';
const timing = '{"kind":"batch","organization":6,"batchIndex":124,"durationMs":12166}\n';
const seedStop = { organization: 6, batchIndex: 124, rule: 'message-batch', durationMs: 12166 };
const artifactNames = ['db-samples.txt', 'db-kernel.txt', 'host-samples.jsonl', 'db.log', 'docker-vm/console.log', 'docker-vm/init.log'];

function fixture(t: TestContext, {
  stop = false, interrupt = false, interruptDuringCollection = false, startupFailure = false, collectionFailure = false,
  pilot = false, smoke = false,
} = {}) {
  const directory = temporary(t), output = directory + '/output', vmLogDirectory = directory + '/vm';
  mkdirSync(vmLogDirectory);
  for (const name of ['console', 'init']) writeFileSync(vmLogDirectory + '/' + name + '.log', '2026-11-30T00:00:00Z kernel: ready\n');
  const config: Config = {
    target: 'local', app: 'app', db: 'db', generator: 'generator', sha: testImage.revision,
    imageId: testImage.imageId, baselineImageId: pilot || smoke ? undefined : baseline.imageId,
    output, scenario: smoke ? 'smoke' : 'pool-overhead', mode: smoke ? 'smoke' : 'formal', pilot, attempts: smoke ? 1 : 3,
    reviewedPatchSha256: patchSha256, ...(pilot ? { pilotSeconds: 30 } : {}),
  };
  const events: string[] = [], rawPaths: string[] = [];
  const listeners = new Map<string, () => void>();
  let stopLoops: () => void = () => {};
  const loopsStopped = new Promise<void>(resolve => { stopLoops = resolve; });
  let dbRaw = '', secret = '', dbRoot = '';
  const self = '--- self 9 (sh) S 1 9 9 0 -1 0 0 0 0 0 1 1 0 0 20';
  const runtime: Runtime = {
    startSpace:{platform:'darwin',freeBytes:()=>300*GiB},
    vmLogDirectory, on: (signal, listener) => { listeners.set(signal, listener); }, off: signal => { listeners.delete(signal); }, transfer: async () => {},
    exec: async command => {
      const { program, args, log, signal } = command;
      const text = args.join(' ');
      const ok = (stdout = '') => ({ code: 0, stdout });
      if (program === 'docker' && args[0] === 'image') {
        if (args.at(-1) === testImage.imageId) return ok(JSON.stringify(inspectImage()));
        const [image] = inspectImage(baseline);
        Object.assign(image.Config.Labels, { [baselinePatchLabel]: patchSha256 });
        return ok(JSON.stringify([image]));
      }
      if (program === 'docker' && args.includes('fukulow-sampler')) {
        const postgres = args.includes('PGOPTIONS=-c statement_timeout=2000');
        events.push(postgres ? 'start postgres' : 'start kernel');
        rawPaths.push(log!);
        writeFileSync(log!, (postgres
          ? ['--- pid 40', '--- clk_tck 100', '--- child 41', ...Array.from({ length: snapshotsPerSession }, (_, i) =>
            [JSON.stringify({ atMs: i + 1, checkpointer: {}, wal: {}, io: [] }), 'Time: 2.0 ms']).flat(), '--- psql-exit 0']
          : ['--- pid 9', '--- clk_tck 100', '=== 1.0', ...kernelFiles.map(file => '==> ' + file + ' <=='), secret])
          .concat(self, '--- stopped').join('\n'));
        // The host sampler opens this path after the two DB samplers have started.
        if (postgres && startupFailure) mkdirSync(output + '/formal/host-samples.jsonl');
        await Promise.race([loopsStopped, new Promise(resolve => signal!.addEventListener('abort', resolve, { once: true }))]);
        events.push(postgres ? 'end postgres' : 'end kernel');
        return ok();
      }
      if (program === 'docker' && args.includes(stopFile)) { events.push('stop samplers'); stopLoops(); return ok(); }
      if (program === 'docker' && args.includes('{{.State.StartedAt}}')) return ok('2026-11-30T00:00:00Z');
      if (text.includes('docker logs --follow')) {
        events.push('start db log');
        dbRaw = log!;
        rawPaths.push(dbRaw);
        writeFileSync(dbRaw, prefix + 'LOG:  checkpoint starting: time\n' + prefix + 'STATEMENT:  INSERT secret\n');
        await new Promise(resolve => signal!.addEventListener('abort', resolve, { once: true }));
        events.push('end db log');
        return ok();
      }
      if (program === 'docker' && text.includes('RAISE LOG')) {
        events.push('mark db log');
        if (interruptDuringCollection) listeners.get('SIGINT')!();
        appendFileSync(dbRaw, prefix + 'LOG:  ' + /fukulow-log-end-[a-f0-9]+/.exec(text)![0] + '\n');
        return ok();
      }
      if (program === 'iostat' || program === 'vm_stat') { events.push(program); return ok('counters'); }
      if (program === 'log') {
        events.push('host log');
        return collectionFailure ? { code: 1, stdout: '' } : ok('powerd: ' + secret);
      }
      if (text.includes('docker logs --timestamps')) return ok();
      if (program === 'tar') {
        const archive = args.indexOf('-czf');
        if (archive >= 0) writeFileSync(args[archive + 1]!, 'stub archive');
        else {
          const destination = args.at(-1)!;
          const arm = overheadOrder[Number(destination.split('attempt-').at(-1)) - 1];
          const report = pilot ? { sustained: true, acceptance: false } : smoke ? { acceptance: false } : {
            arm,
            metrics: Object.fromEntries(overheadMetrics.map(metric => [metric, 100])),
            samples: Object.fromEntries(Object.keys(overheadClasses).map(name => [name, 1500])),
            conditions: Object.fromEntries(overheadConditionKeys.map(key => [key, key === 'target' ? 'local' : 'same'])),
            imageDigest: arm === 'B' ? baseline.imageId : testImage.imageId,
            reasons: [],
          };
          writeFileSync(destination + '/judgment.json', JSON.stringify(report));
        }
        return ok();
      }
      const bootstrap = program === 'sh' && /umask 077; mkdir -p '([^']+)'/.exec(text);
      if (bootstrap) {
        const root = bootstrap[1]!;
        mkdirSync(root + '/harness', { recursive: true, mode: 0o700 });
        t.after(() => rmSync(resolve(root, '..'), { recursive: true, force: true }));
        return ok();
      }
      const invocation = program === 'sh' && /NODE_EXTRA_CA_CERTS='([^']+)\/ca.crt'.*?dms-formal-host.ts' '([^']+)'/.exec(text);
      if (invocation) {
        const [, root, operation] = invocation;
        events.push(operation!);
        const save = (name: string, value: unknown) => writeFileSync(root + '/' + name, JSON.stringify(value));
        if (operation === 'preflight') save('preflight.json', { machine: 'local' });
        if (operation === 'stage-local-images') {
          save('source-toolchains.json', { sha: testImage.revision });
          save('overhead-images.json', {});
        }
        if (operation === 'app' || operation === 'database') save('image.json', inspectImage());
        if (operation === 'app') writeFileSync(root + '/ca.crt', 'cert');
        if (operation === 'database') {
          dbRoot = root!;
          secret = JSON.parse(readFileSync(dbRoot + '/state.json', 'utf8')).dbPassword;
        }
        if (operation === 'seed') {
          mkdirSync(root + '/formal');
          writeFileSync(root + '/formal/seed-timing.jsonl', timing);
          if (stop) save('formal/seed-stop.json', seedStop);
          else {
            for (let i = 0; i < (smoke ? 1 : 10); i++) save('formal/org-' + i + '.json', {});
            save('deep.json', {});
          }
          appendFileSync(vmLogDirectory + '/console.log', '2026-11-30T00:00:01Z during seed ' + secret + '\n');
          if (interrupt) listeners.get('SIGINT')!();
          events.push('seed ended');
          return { code: stop || interrupt ? 1 : 0, stdout: '' };
        }
        if (operation === 'snapshot' && !startupFailure) for (const file of artifactNames) assert.ok(existsSync(output + '/formal/' + file), file);
        if (pilot && operation === 'start-app') {
          assert.deepEqual(JSON.parse(readFileSync(output + '/metadata.json', 'utf8')).seedInstrumentation.collectionFailures, []);
          assert.ok(readFileSync(output + '/formal/host.log', 'utf8'));
        }
        if (operation === 'reduce') writeFileSync(root + '/summary-' + /'reduce' (\d+)/.exec(text)![1] + '.tgz', 'summary');
        return ok();
      }
      if (program === 'cp' || args[0]?.endsWith('dms-formal-local.ts') ||
          (program === 'sh' && args[1]?.startsWith('mkdir -p '))) return execute(command);
      return ok();
    },
  };
  const json = (file: string) => JSON.parse(readFileSync(output + '/' + file, 'utf8'));
  const read = (file: string) => readFileSync(output + '/formal/' + file, 'utf8');
  function assertCollection() {
    const expected = ['start kernel', 'start postgres', 'iostat', 'vm_stat', 'start db log', 'seed', 'seed ended',
      'stop samplers', 'end kernel', 'end postgres', 'mark db log', 'end db log', 'host log'];
    assert.deepEqual(events.filter(event => expected.includes(event)), expected);
    assert.ok(events.indexOf('database') < events.indexOf('start kernel'));
    assert.ok(events.includes('cleanup'));
    for (const operation of ['snapshot', 'restore', 'overhead-arm', 'observe', 'generators', 'cleanup'])
      if (events.includes(operation)) assert.ok(events.indexOf(operation) > events.indexOf('host log'), operation);
    for (const file of artifactNames) assert.ok(read(file), file);
    assert.match(read('docker-vm/console.log'), /during seed/);
    assert.doesNotMatch(read('docker-vm/console.log'), new RegExp(secret));
    assert.doesNotMatch(read('db-kernel.txt'), new RegExp(secret));
    assert.doesNotMatch(read('db.log'), /INSERT secret|fukulow-log-end/);
    assert.equal(read('seed-timing.jsonl'), timing);
    assert.equal(existsSync(output + '/formal/formal'), false);
    assert.equal(rawPaths.length, 3);
    assert.ok(rawPaths.every(path => path.startsWith(dbRoot + '/sampler-raw/')));
    assert.deepEqual(readdirSync(dbRoot + '/sampler-raw'), []);
    assert.equal(json('metadata.json').seedInstrumentation.collection.dbLogStream.status, 'complete');
  }
  return { config, runtime, events, json, assertCollection, output,
    workerState: () => JSON.parse(readFileSync(dbRoot + '/state.json', 'utf8')),
    seedStop: () => JSON.parse(readFileSync(dbRoot + '/formal/seed-stop.json', 'utf8')) };
}

test('formal pool overhead collects seed evidence before the snapshot, restores and measured arms', async t => {
  const { config, runtime, events, json, assertCollection } = fixture(t);
  const result = await run(config, runtime);
  assertCollection();
  assert.deepEqual(json('metadata.json').seedInstrumentation.collectionFailures, []);
  assert.equal(events.filter(event => event === 'snapshot').length, 1);
  assert.equal(events.filter(event => event === 'restore').length, 6);
  assert.equal(json('overhead-comparison.json').status, 'PASS');
  assert.equal(result.infrastructureFailure, false);
});

test('a formal seed stop collects evidence before cleanup and preserves the seed failure', async t => {
  const { config, runtime, events, json, assertCollection, seedStop: retainedStop } = fixture(t, { stop: true });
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
  const { config, runtime, events, json } = fixture(t, { interrupt: true });
  await assert.rejects(run(config, runtime), /sh failed \(exit 1\)/);
  assert.equal(events.filter(event => event === 'stop samplers').length, 1);
  assert.ok(events.indexOf('seed ended') < events.indexOf('stop samplers'));
  assert.ok(events.indexOf('end db log') > events.indexOf('stop samplers'));
  assert.ok(events.indexOf('end db log') < events.indexOf('cleanup'));
  assert.deepEqual(json('metadata.json').seedInstrumentation.collectionFailures, ['host.log: failed']);
  assert.ok(!events.some(event => ['snapshot', 'restore', 'overhead-arm'].includes(event)));
});

test('a partial collector startup stops the started samplers and the formal run continues', async t => {
  const { config, runtime, events, json } = fixture(t, { startupFailure: true });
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
  const { config, runtime, events, json } = fixture(t, { interruptDuringCollection: true });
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
  const complete = fixture(t), failed = fixture(t, { collectionFailure: true });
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
  const { config, runtime, events, json, assertCollection, workerState } = fixture(t, { pilot: true });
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
  const { config, runtime, events, json, assertCollection, output } = fixture(t, { pilot: true, stop: true, collectionFailure });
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
  const { config, runtime, events, json } = fixture(t, { pilot: true, interrupt: true });
  await assert.rejects(run(config, runtime), /sh failed \(exit 1\)/);
  assert.ok(events.indexOf('stop samplers') > events.indexOf('seed ended'));
  assert.ok(events.indexOf('end db log') > events.indexOf('stop samplers'));
  assert.ok(events.indexOf('cleanup') > events.indexOf('end db log'));
  assert.equal(json('metadata.json').seedInstrumentation.collection.dbLogStream.status, 'complete');
  assert.equal(json('status.json').outcome, 'infrastructure-failed');
  assert.ok(!events.some(event => ['snapshot', 'restore', 'observe', 'generators'].includes(event)));
});

test('smoke runs without seed instrumentation', async t => {
  const { config, runtime, events, json, output } = fixture(t, { smoke: true });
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
