import assert from 'node:assert/strict';
import { test } from 'node:test';
import { queue } from './queue.ts';
import { configureCompose, verifyAppSettings } from './stack.ts';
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
  assert.ok(job.command.includes('--rehearsal'));
  assert.equal(job.env?.FUKULOW_287_OWNER, owner);
  assert.ok(job.gate?.includes('measurement'));
  const formal = queue('formal', kit, marker, go, pins, owner, 'measurement').jobs[0];
  assert.deepEqual(formal.command.slice(-5), ['--formal', kit + '/formal', kit + '/pins.json',
    kit + '/rehearsal', kit + '/formal-go.json']);
  assert.throws(() => queue('formal', kit, '/tmp/HOST-BUSY', go, pins, owner, 'measurement'));
});

test('pins container quotas in the scratch compose and requires default app settings', () => {
  const source = 'services:\n  app:\n    image: app\n  migrate:\n    image: app\n  db:\n    image: original\n';
  const compose = configureCompose(source, pins.db, true);
  assert.match(compose, /app:\n    cpus: 8\n    mem_limit: 4g/);
  assert.match(compose, /db:\n    cpus: 8\n    mem_limit: 32g/);
  assert.ok(compose.endsWith(`image: ${pins.db}\n`));
  assert.match(configureCompose(source, '', false), /image: original/);
  const env = ['FUKULOW_SEND_BURST=10', 'FUKULOW_SEND_REFILL_PER_SECOND=1'];
  assert.doesNotThrow(() => verifyAppSettings(env));
  assert.throws(() => verifyAppSettings(env.concat('FUKULOW_DB_MAX_CONNECTIONS=32')));
  assert.throws(() => verifyAppSettings(['FUKULOW_SEND_BURST=20', env[1]]));
});
