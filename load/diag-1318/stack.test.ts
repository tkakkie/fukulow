import assert from 'node:assert/strict';
import test from 'node:test';
import { launcherClaim } from '../slice5/ubuntu-options.ts';
import { formatHostBusy } from '../launcher/host-busy.ts';
import { validateSettings } from './stack.ts';
import { checkPlan, options } from './run.ts';

const original = {
  server_version_num: '180007', data_checksums: 'on', autovacuum: 'on',
  autovacuum_vacuum_insert_threshold: '1000', autovacuum_vacuum_insert_scale_factor: '0.2',
  autovacuum_naptime: '60', autovacuum_vacuum_cost_delay: '2', vacuum_cost_limit: '200',
  max_wal_size: '1024', checkpoint_timeout: '300', wal_compression: 'off',
  log_autovacuum_min_duration: '0', track_io_timing: 'on', track_counts: 'on',
};
const encode = (data: Record<string, string>) => JSON.stringify(Object.entries(data).map(([name, setting]) => ({
  name, setting, source: name === 'log_autovacuum_min_duration' || name === 'track_io_timing' ? 'command line' : 'default',
})));

test('settings require PostgreSQL 18.7, checksums, defaults and only the specified command-line additions', () => {
  assert.doesNotThrow(() => validateSettings(encode(original)));
  assert.throws(() => validateSettings(encode({...original, data_checksums: 'off'})), /checksums/);
  assert.throws(() => validateSettings(encode({...original, max_wal_size: '8192'})), /max_wal_size/);
  const changed = [...JSON.parse(encode(original)), {name: 'jit', setting: 'off', source: 'command line'}];
  assert.throws(() => validateSettings(JSON.stringify(changed)), /extra PostgreSQL/);
});

test('launcher evidence requires the current session and job', () => {
  const env = {FUKULOW_LAUNCH_JOB: 'stage-w', FUKULOW_HOST_BUSY: '/work/runs/HOST-BUSY', FUKULOW_LAUNCH_SESSION: 'session1'};
  const record = (jobs: string[], session: string) => () => formatHostBusy('queue', jobs, new Date(), session);
  assert.equal(launcherClaim(env, record(['stage-w'], 'session1')).job, 'stage-w');
  assert.throws(() => launcherClaim(env, record(['other'], 'session1')), /held launcher claim/);
  assert.throws(() => launcherClaim(env, record(['stage-w'], 'session2')), /held launcher claim/);
  assert.throws(() => launcherClaim({}, record(['stage-w'], 'session1')), /held launcher claim/);
});

test('CLI has exclusive modes and a fixed, reversed second block for both rates', () => {
  for (const mode of ['check', 'preflight', 'rehearsal', 'run']) assert.equal(options(['--' + mode]).mode, mode);
  assert.throws(() => options(['--check', '--run']), /exactly one/);
  assert.throws(() => options([]), /exactly one/);
  const plan = checkPlan();
  assert.equal(plan.seed, 131820261207);
  assert.deepEqual(plan.schedule.map(row => row.arm), ['D2','D1a','D0','D0','D1a','D2','D0','D1a','D2','D2','D1a','D0']);
  assert.deepEqual(plan.seconds, {50: 3600, 250: 1200});
  assert.equal(plan.sampleSeconds, 10);
  assert.equal(plan.drainSeconds, 10);
});
