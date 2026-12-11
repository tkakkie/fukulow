import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { before, test, type TestContext } from 'node:test';
import type { Runtime } from '../diag-621/c3-runtime.ts';
import { containerCpuArgs } from '../harness-core/frequency-container-args.ts';
import { measurementSlice } from '../harness-core/frequency-layout.ts';

const worker = '101 k6 run /source/load/topic-send/workload-k6.ts';
const foreign = '102 k6 run /source/load/topic-send/workload-k6.ts';
const id = 'a'.repeat(64);
const group = `/${measurementSlice}/docker-${id}.scope`;
const cpus = containerCpuArgs('client').at(-1);
let ps = '';
let docker: Runtime['docker'];
let placementInspectFormat: string;

const record = { meminfoKiB: { SwapTotal: 0, SwapFree: 0 } };
export const captureUbuntuHost = () => ({ finish: () => ({ before: record, after: record, samples: [] }) });
export const launcherClaim = () => {};
export const ubuntuHostProblems = () => [];
export const hostPlacement = () => ({});
export const bootProblems = undefined, bootSnapshot = undefined, checkBootConditions = undefined,
  checkLauncherPreflight = undefined, preflightHost = undefined, readDockerInfo = undefined, launcherArtifacts = undefined;
export const sleep = undefined;
export const command = (file: string) => { assert.equal(file, 'ps'); return ps; };
const inspectDocker = (...args: string[]) => docker('verify placement', args);
export { inspectDocker as docker };

let cellHost: typeof import('./host.ts').cellHost;
before(async () => {
  const modules = ['../move/diagnostic-host.ts', '../slice5/ubuntu-host.ts', '../slice5/ubuntu-options.ts', '../slice5/stack.ts'];
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if ((context.parentURL?.endsWith('/topic-send/host.ts') && modules.includes(specifier)) ||
          (context.parentURL?.endsWith('/slice5/ubuntu-placement.ts') && specifier === './stack.ts'))
        return { url: import.meta.url, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  try {
    ({ cellHost } = await import('./host.ts'));
    ({ placementInspectFormat } = await import('../slice5/ubuntu-placement.ts'));
  } finally { hooks.deregister(); }
});

function fixture(t: TestContext) {
  const state = { Status: 'running', Running: true, Restarting: false, OOMKilled: false, Pid: 101, StartedAt: 'start' };
  let present = true;
  let restart = 0;
  let swap = '0';
  let stopWhileReadingSwap = false;
  let stopWhileReadingCgroup = false;
  ps = '';
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (path: unknown, ...args: unknown[]) => {
    if (path === '/proc/101/cgroup') {
      if (!stopWhileReadingCgroup) return `0::${group}\n`;
      Object.assign(state, { Status: 'exited', Running: false, Pid: 0 });
      throw Object.assign(new Error('process exited'), { code: 'ESRCH' });
    }
    if (path === '/proc/102/cgroup') return `0::${group}-foreign\n`;
    if (path === '/proc/101/status') return `Cpus_allowed_list:\t${cpus}\n`;
    if (path === `/sys/fs/cgroup${group}/cpuset.cpus.effective`) return cpus;
    if (path === `/sys/fs/cgroup${group}/memory.swap.current`) {
      if (!stopWhileReadingSwap) return swap;
      Object.assign(state, { Status: 'exited', Running: false, Pid: 0 });
      throw Object.assign(new Error('cgroup went away'), { code: 'ENOENT' });
    }
    return Reflect.apply(read, fs, [path, ...args]);
  });
  syncBuiltinESMExports();
  docker = (_operation, args) => {
    if (args[0] === 'ps') return !present ? '' : args.includes('-a') ? `${id} k6` : 'k6';
    assert.equal(args[0], 'inspect');
    assert.ok(args[3] === 'k6' || args[3] === id);
    switch (args[2]) {
      case placementInspectFormat: return JSON.stringify([state.Pid, cpus, measurementSlice, id]);
      case '[{{json .State}},{{.RestartCount}}]': return JSON.stringify([state, restart]);
      default: return assert.fail(`unexpected inspect format ${args[2]}`);
    }
  };
  const runtime = { docker };
  const host = cellHost({ out: '.', runtime, containers: [['k6', 'client']] });
  t.after(() => {
    host.finish();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { host, state, workers: (value: string) => { ps = value; }, remove: () => { present = false; },
    restart: () => { restart++; }, useSwap: () => { swap = '4096'; },
    stopWhileReadingSwap: () => { stopWhileReadingSwap = true; },
    stopWhileReadingCgroup: () => { stopWhileReadingCgroup = true; } };
}

test('own k6 worker is allowed before CPU placement registration', t => {
  const { host, workers } = fixture(t);
  workers(worker);
  host.sample();
  assert.deepEqual(host.finish().reasons, []);
});

test('stale running list can show an own container before it starts', t => {
  const { host, state } = fixture(t);
  Object.assign(state, { Status: 'created', Running: false, Pid: 0, StartedAt: '' });
  host.sample();
  assert.deepEqual(host.finish().reasons, []);
});

for (const registered of [false, true]) {
  test(`foreign worker is detected ${registered ? 'after' : 'before'} CPU placement registration`, t => {
    const { host, workers } = fixture(t);
    if (registered) host.placement('k6', 'client');
    workers(`${worker}\n${foreign}`);
    host.sample();
    const { checks, reasons } = host.finish();
    assert.deepEqual(reasons, ['foreign measurement worker process appeared']);
    assert.deepEqual(checks.map(row => (row as { foreign: string[] }).foreign), [[foreign]]);
  });
}

const failure = 'container failed, restarted, OOM-killed or swapped';
for (const problem of ['stop', 'disappearance', 'restart', 'OOM'] as const) {
  test(`unexpected container ${problem} is detected`, t => {
    const { host, state, remove, restart } = fixture(t);
    host.placement('k6', 'client');
    if (problem === 'stop') Object.assign(state, { Status: 'exited', Running: false, Pid: 0 });
    if (problem === 'disappearance') remove();
    if (problem === 'restart') restart();
    if (problem === 'OOM') Object.assign(state, { Status: 'exited', Running: false, Pid: 0, OOMKilled: true });
    host.sample();
    assert.ok(host.finish().reasons.includes(failure));
  });
}

test('planned k6 exit between the running list and PID read is accepted', t => {
  const { host, state } = fixture(t);
  host.placement('k6', 'client');
  host.expectStop('k6');
  Object.assign(state, { Status: 'exited', Running: false, Pid: 0 });
  host.sample();
  assert.deepEqual(host.finish().reasons, []);
});

test('planned k6 exit between state and cgroup reads is accepted', t => {
  const { host, stopWhileReadingSwap } = fixture(t);
  host.placement('k6', 'client');
  host.expectStop('k6');
  stopWhileReadingSwap();
  host.sample();
  assert.deepEqual(host.finish().reasons, []);
});

test('ESRCH during a planned k6 exit is accepted after re-reading state', t => {
  const { host, stopWhileReadingCgroup } = fixture(t);
  host.expectStop('k6');
  stopWhileReadingCgroup();
  host.sample();
  const { checks, reasons } = host.finish();
  assert.deepEqual(reasons, []);
  assert.partialDeepStrictEqual(checks, [{ states: [{ name: 'k6', running: false }] }]);
});

test('a planned k6 exit still reports OOM', t => {
  const { host, state } = fixture(t);
  host.placement('k6', 'client');
  host.expectStop('k6');
  Object.assign(state, { Status: 'exited', Running: false, Pid: 0, OOMKilled: true });
  host.sample();
  assert.deepEqual(host.finish().reasons, [failure]);
});

test('a running container still fails the swap check', t => {
  const { host, useSwap } = fixture(t);
  useSwap();
  host.sample();
  assert.deepEqual(host.finish().reasons, [failure]);
});
