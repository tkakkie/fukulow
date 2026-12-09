import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseCpuList } from '../harness-core/cpusets.ts';
import { sets796 } from '../harness-core/frequency-layout.ts';
import { queue } from './queue.ts';
import { checkComposeCpuQuotas, configureCompose, verifyAppSettings } from './stack.ts';
import { revision, patchHash, ubuntuPostgres, type MeasurementPins } from './pins.ts';

const pins: MeasurementPins = {harness: 'a'.repeat(40), revision, patchHash, app: 'sha256:' + 'b'.repeat(64),
  db: 'sha256:' + 'c'.repeat(64), platform: 'linux/amd64', smoke: false, ubuntuPostgres};
const owner = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

test('Ubuntu launcher holds the named lock and attaches the correct job and image pins', () => {
  const kit = '/tmp/fukulow/runs/287', marker = '/tmp/fukulow/runs/HOST-BUSY';
  const go = {date: '2026-12-09', quote: 'Issue 287 go'};
  const q = queue('rehearsal', kit, marker, go, pins, owner, 'measurement');
  assert.equal(q.hostBusy, marker);
  assert.equal(q.jobs.length, 1);
  const job = q.jobs[0];
  assert.equal(job.commit, pins.harness);
  assert.equal(job.image, pins.db);
  assert.deepEqual(job.go, go);
  assert.equal(job.workloadLabel, 'io.fukulow.edit-delete-287=' + owner);
  assert.ok(job.command.includes('--slice=fukulow796.slice'));
  assert.ok(job.command.includes(`--property=AllowedCPUs=${sets796.client.join(',')}`));
  assert.ok(job.command.includes('--rehearsal'));
  assert.equal(job.env?.FUKULOW_287_OWNER, owner);
  assert.ok(job.gate?.includes('measurement'));
  const formal = queue('formal', kit, marker, go, pins, owner, 'measurement').jobs[0];
  assert.deepEqual(formal.command.slice(-5), ['--formal', kit + '/formal', kit + '/pins.json',
    kit + '/rehearsal', kit + '/formal-go.json']);
  assert.throws(() => queue('formal', kit, '/tmp/HOST-BUSY', go, pins, owner, 'measurement'));
});

test('Ubuntu compose fits the #796 daemon and partitions the workload CPUs', () => {
  const source = readFileSync(new URL('../compose.yml', import.meta.url), 'utf8');
  const compose = configureCompose(source, pins.db, true);
  const daemonCpuCount = sets796.housekeeping.length;
  for (const [, quota] of compose.matchAll(/^\s+cpus:\s*([\d.]+)$/gm)) {
    assert.ok(Number(quota) <= daemonCpuCount, `CPU quota ${quota} exceeds Docker NCPU ${daemonCpuCount}`);
  }
  const app = parseCpuList(/^  app:\n    cpuset: "([^"]+)"/m.exec(compose)![1]);
  const db = parseCpuList(/^  db:\n    cpuset: "([^"]+)"/m.exec(compose)![1]);
  assert.deepEqual(app, [2, 4, 10]);
  assert.deepEqual(db, [6, 12, 14]);
  const used = [...app, ...db, ...sets796.client, ...sets796.housekeeping];
  assert.equal(new Set(used).size, used.length);
  assert.equal([...compose.matchAll(/^    cgroup_parent: fukulow796\.slice$/gm)].length, 3);
  assert.match(compose, /migrate:\n    cpuset: "2,4,10"/);
});

test('pins container quotas in the scratch compose and requires default app settings', () => {
  const source = 'services:\n  app:\n    image: app\n  migrate:\n    image: app\n  db:\n    image: original\n';
  const compose = configureCompose(source, pins.db, true);
  assert.match(compose, /app:\n    cpuset: "2,4,10"\n    cgroup_parent: fukulow796\.slice\n    mem_limit: 4g/);
  assert.match(compose, /db:\n    cpuset: "6,12,14"\n    cgroup_parent: fukulow796\.slice\n    mem_limit: 32g/);
  assert.ok(compose.endsWith(`image: ${pins.db}\n`));
  const smoke = configureCompose(source, '', false);
  assert.match(smoke, /app:\n    cpus: 8\n    mem_limit: 4g/);
  assert.match(smoke, /db:\n    cpus: 8\n    mem_limit: 32g\n    image: original/);
  const env = ['FUKULOW_SEND_BURST=10', 'FUKULOW_SEND_REFILL_PER_SECOND=1'];
  assert.doesNotThrow(() => verifyAppSettings(env));
  assert.throws(() => verifyAppSettings(env.concat('FUKULOW_DB_MAX_CONNECTIONS=32')));
  assert.throws(() => verifyAppSettings(['FUKULOW_SEND_BURST=20', env[1]]));
});

test('Ubuntu compose preflight checks service quotas against the reported daemon count', () => {
  const config = (db: object) => JSON.stringify({services: {db}});
  assert.doesNotThrow(() => checkComposeCpuQuotas(config({cpuset: '6,12,14'}), 4));
  assert.doesNotThrow(() => checkComposeCpuQuotas(config({cpus: 4}), 4));
  assert.throws(() => checkComposeCpuQuotas(config({cpus: 4}), 3), /db CPU quota 4 with NCPU 3/);
  assert.throws(() => checkComposeCpuQuotas(config({cpus: 8}), 4), /db CPU quota 8 with NCPU 4/);
  assert.throws(() => checkComposeCpuQuotas(config({deploy: {resources: {limits: {cpus: '4.01'}}}}), 4),
    /db CPU quota 4.01 with NCPU 4/);
  assert.throws(() => checkComposeCpuQuotas(config({}), NaN), /Invalid Docker NCPU/);
});
