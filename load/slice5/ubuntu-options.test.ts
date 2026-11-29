import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatHostBusy } from '../launcher/host-busy.ts';
import { launcherArtifacts, launcherClaim, ubuntuCpuSets, ubuntuMode } from './ubuntu-options.ts';
import { launchRecordProblems } from './ubuntu-launch-record.ts';

test('recorded Ubuntu run refuses a missing or mismatched launcher claim', () => {
  const env = { FUKULOW_LAUNCH_JOB: 'u1', FUKULOW_HOST_BUSY: '/runs/HOST-BUSY', FUKULOW_LAUNCH_SESSION: 'session-1' };
  const claim = (job: string, session: string) => () => formatHostBusy('queue', [job], new Date(0), session);
  assert.throws(() => launcherClaim({}, claim('u1', 'session-1')), /held launcher claim/);
  assert.throws(() => launcherClaim(env, claim('u2', 'session-1')), /held launcher claim/);
  assert.throws(() => launcherClaim(env, claim('u1', 'session-2')), /held launcher claim/);
  assert.equal(launcherClaim(env, claim('u1', 'session-1')).job, 'u1');
});

test('Ubuntu rejects missing, partial or unregistered CPU sets', () => {
  assert.throws(() => ubuntuCpuSets(undefined), /requires --cpu-sets/);
  assert.throws(() => ubuntuCpuSets('server=2;client=1'), /requires housekeeping/);
  assert.throws(() => ubuntuCpuSets('server=2;housekeeping=0'), /needs exactly server/);
  assert.throws(() => ubuntuCpuSets('server=2;client=1;housekeeping=0'), /registered #796 layout/);
  assert.deepEqual(ubuntuCpuSets('client=1,3,5,9,11,13;server=2,4,6,10,12,14;housekeeping=0,7,8,15').housekeeping, [0, 7, 8, 15]);
});

test('Ubuntu requires exactly one explicit run stage', () => {
  assert.throws(() => ubuntuMode([]), /exactly one/);
  assert.throws(() => ubuntuMode(['--smoke', '--recorded']), /exactly one/);
  assert.equal(ubuntuMode(['--rehearsal']), 'rehearsal');
});

test('launcher clock events and unreadable clock evidence invalidate the record', () => {
  const launch = launcherArtifacts({ job: 'u2', marker: '/runs/HOST-BUSY', session: 'test' }, '/runs/chain');
  const read = (value: unknown) => (path: string) => {
    if (path === launch.clockEvents) return value;
    throw new Error('no file');
  };
  const clean = { launchSession: 'test', cursor: 'cursor', ok: true, events: [], unparsed: 0 };
  assert.ok(!launchRecordProblems(launch, '/out', read(clean)).some(problem => problem.includes('clock')));
  for (const invalid of [{ ...clean, events: ['clock set'] }, { ...clean, ok: false }, { ...clean, launchSession: 'other' }])
    assert.ok(launchRecordProblems(launch, '/out', read(invalid)).some(problem => problem.includes('clock events')));
  assert.ok(launchRecordProblems(launch, '/out', read(undefined)).some(problem => problem.includes('clock record')));
});
