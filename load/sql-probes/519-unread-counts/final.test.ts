import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir as systemTmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseCpuList } from '../../harness-core/cpusets.ts';
import { cpus796, measuredSetsArg, measurementSlice, sets796 } from '../../harness-core/frequency-layout.ts';
import { hostAffinity, policy, session } from './frequency-fixture.ts';
import { requireMeasurementSlice as requireSlice, sharedContainerCpuReadback as readContainer } from './standalone-containers.ts';

export { hostAffinityProblems } from './frequency-host-affinity.ts';
export { standaloneServerArgs } from './standalone-containers.ts';
export { loadavg, platform, release, totalmem } from 'node:os';
export const cpus = () => cpus796;
export const tmpdir = () => scratch;
export const hostRecord = () => ({});
export const linuxViolations = () => [];
export const frequencyRequest = () => ({ stage: 'control', helper: '/mock-perf-helper', session, launchPolicy: policy });
export const frequencyRun = () => ({ start: async () => {}, finish: () => {} });
export const assertHelperOrder = (helper: string, order: number) => {
  assert.equal(helper, '/mock-perf-helper');
  assert.equal(order, 3);
  checkedOrder = true;
};

let scratch: string;
let checkedOrder = false;
let frequency: boolean, sliceMask: string;
const launched: string[] = [], removed: string[] = [];
const launchArgs: string[][] = [];
const stopped = 'fixture stop after container launch';
const result = (stdout = '') => ({ status: 0, stdout, stderr: '' });
const stoppedResult = { status: 1, stdout: '', stderr: stopped };
const containerId = 'a'.repeat(64);
const cgroup = `/${measurementSlice}/docker-${containerId}.scope`;

export const requireMeasurementSlice = (sets: Parameters<typeof requireSlice>[0]) => requireSlice(sets, () => sliceMask);
export const sharedContainerCpuReadback = (inspect: string, target: Parameters<typeof readContainer>[1]) =>
  readContainer(inspect, target, path => {
    if (path === '/proc/123/cgroup') return `0::${cgroup}\n`;
    assert.equal(path, `/sys/fs/cgroup${cgroup}/cpuset.cpus.effective`);
    return '1-6,9-14\n';
  });

export function readHostAffinity(launchSession: string) {
  const record = hostAffinity(launchSession);
  if (removed.length === 2) {
    record.rootTasks = { '42': { name: 'late-kthread', cpus: [0, 8], movable: true } };
  }
  return record;
}

export function execFile() {
  assert.fail('unexpected asynchronous command');
}

export function spawnSync(command: string, args: string[]) {
  const [operation, option] = args;
  if (command === 'sh' && operation === '-c') {
    mkdirSync(join(args[3], 'server/migrations'), { recursive: true });
    return result();
  }
  if (command === 'git') {
    if (operation === 'rev-parse') return result(option === 'fd6a5949^' ? '5ef561e5' : option.split('^')[0]);
    if (operation === 'merge-base') return result();
    if (operation === 'diff' && option === '--name-only') return result('server/migrations/202611221100_unread_counts.sql');
    if (operation === 'diff' && option === '--name-status') return result('A\tserver/migrations/202611231100_unread_counts_update_first.sql');
    if (operation === 'show') return result('pub(super) const LIST_COUNTS_SQL: &str = r#"SELECT 1"#;');
  }
  if (command === 'docker') {
    if (frequency) assert.ok(checkedOrder, 'helper order must be checked before Docker commands');
    if (operation === 'logs') {
      assert.equal(removed.length, 0);
      return result('fixture checkpoint log');
    }
    if (operation === 'ps' || args.includes('pg_isready')) return result();
    if (operation === 'exec') {
      if (args.at(-1) === '/proc/1/status') return result(`Cpus_allowed_list: ${sets796.server}\n`);
      if (args.at(-1) === '/proc/self/status') return result(`Cpus_allowed_list: ${sets796.client}\n`);
      assert.deepEqual(args.slice(3, 7), ['taskset', '-c', sets796.client.join(','), 'psql']);
      return stoppedResult;
    }
    if (operation === 'inspect') return frequency ? stoppedResult : result(`${containerId} 123`);
    if (operation === 'run') {
      launchArgs.push(args);
      if (args.includes('--name')) launched.push(args[args.indexOf('--name') + 1]);
      return result();
    }
    if (operation === 'rm') {
      removed.push(args.at(-1)!);
      return result();
    }
  }
  assert.fail(`unexpected command: ${command} ${operation}`);
}

async function runFinal(t: TestContext, mode: 'frequency' | 'standalone', mask = '1-6,9-14') {
  checkedOrder = false;
  frequency = mode === 'frequency';
  sliceMask = mask;
  launched.length = removed.length = launchArgs.length = 0;
  scratch = mkdtempSync(join(realpathSync(systemTmpdir()), 'fukulow-final-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const marker = join(scratch, 'HOST-BUSY');
  const out = join(scratch, 'out');
  writeFileSync(marker, `session ${session}\n`);
  const entry = new URL('./final.ts', import.meta.url);
  entry.searchParams.set('fixture', t.name);
  const flags = frequency ? ['--diagnostic', '--frequency-v3', 'control'] : ['--smoke'];
  t.mock.property(process, 'argv', [process.execPath, entry.pathname, ...flags, '--sends-only',
    '--out', out, '--cpu-sets', `${measuredSetsArg};housekeeping=${sets796.housekeeping}`]);
  t.mock.property(process, 'env', { FUKULOW_HOST_BUSY: marker, FUKULOW_LAUNCH_SESSION: session });
  t.mock.method(process, 'chdir', () => {});
  t.mock.method(process, 'exit', (status: number) => { throw new Error(`exit ${status}`); });
  const error = t.mock.method(console, 'error', () => {});
  const mocked = new Set(['node:child_process', 'node:os', '../../harness-core/host-record.ts', './frequency-run.ts',
    './frequency-collector.ts', './frequency-host-affinity.ts', './standalone-containers.ts']);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      return context.parentURL === entry.href && mocked.has(specifier)
        ? { url: import.meta.url, shortCircuit: true }
        : nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  await assert.rejects(import(entry.href), { message: 'exit 1' });
  return { out, error: String(error.mock.calls[0]?.arguments[0]),
    read: (name: string) => JSON.parse(readFileSync(join(out, name), 'utf8')) };
}

test('a final frequency run writes a fresh finish affinity file after cleaning up both containers', async t => {
  const { out, error, read } = await runFinal(t, 'frequency');
  assert.match(error, /fixture stop after container launch/);
  assert.equal(launched.length, 2);
  assert.deepEqual(removed, [...launched].reverse());
  assert.deepEqual(read('frequency-host-affinity.json'), hostAffinity());
  assert.deepEqual(read('frequency-host-affinity-after.json'), readHostAffinity(session));
  assert.match(readFileSync(join(out, 'postgres.log'), 'utf8'), /fixture checkpoint log/);
  assert.equal(read('status.json').complete, false);
});

test('standalone --cpu-sets launches one shared container and records both pins within its effective cpuset', async t => {
  const { error, read } = await runFinal(t, 'standalone');
  assert.match(error, /fixture stop after container launch/);
  assert.equal(launchArgs.length, 1);
  const args = launchArgs[0];
  assert.equal(args[args.indexOf('--cgroup-parent') + 1], measurementSlice);
  const requested = parseCpuList(args[args.indexOf('--cpuset-cpus') + 1]);
  const placement = read('container-cpusets.json');
  assert.equal(placement.cgroup, cgroup);
  assert.deepEqual(placement.effective, requested);
  for (const role of ['server', 'client'] as const) {
    assert.deepEqual(placement[role], sets796[role]);
    assert.ok(sets796[role].every(cpu => requested.includes(cpu)));
  }
});

test('standalone --cpu-sets fails before Docker run when the slice has the housekeeping cpuset', async t => {
  const { error, read } = await runFinal(t, 'standalone', '0,7-8,15');
  assert.match(error, /fukulow796\.slice effective cpuset \(0,7-8,15\) excludes requested CPUs 1,2,3,4,5,6,9,10,11,12,13,14/);
  assert.equal(launchArgs.length, 0);
  assert.equal(read('status.json').complete, false);
});
