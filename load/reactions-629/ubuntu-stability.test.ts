import assert from 'node:assert/strict';
import test from 'node:test';
import { cpus796, measuredCpus, sets796 } from '../harness-core/frequency-layout.ts';
import { sleepUnits, timerServices, updateUnits, type HostRecord } from '../harness-core/host-record.ts';
import { formatHostBusy } from '../launcher/host-busy.ts';
import { config } from './config.ts';
import { hostProfile } from './host-profile.ts';
import type { ProcessSnapshot } from './linux-process-cpu.ts';
import { withReplayHostChecks } from './replay-runner.ts';
import { ubuntuClaim } from './ubuntu-claim.ts';
import { containerDifferences, dockerPinnedUbuntu, localSocketPath } from './ubuntu-docker.ts';
import { effectiveHostCpus, housekeepingProblem } from './ubuntu-placement.ts';
import { pgbenchPlacement } from './ubuntu-refill.ts';
import { judgeQuietUbuntu, ubuntuHostChecks, ubuntuSampler } from './ubuntu-stability.ts';
import { validateConfig } from './validate-config.ts';

test('selects only the two supported host profiles and freezes the published limits', () => {
  assert.throws(() => hostProfile('win32'), /Unsupported measurement platform/);
  assert.deepEqual(hostProfile('darwin'), { name: 'Mac', limits: {
    settleMs: 2000, cooldownMs: 2000, quietSamples: 3, quietSampleSpacingMs: 1000, maxQuietWaitMs: 120000,
    maxLoadPerCpu: 0.5, maxForeignProcessCpu: 20, maxTotalForeignCpu: 80,
    dockerCpus: 10, dockerMemoryMiB: 20480, dockerMemoryOverheadMiB: 1024,
  } });
  assert.deepEqual(hostProfile('linux'), { name: 'Ubuntu', limits: config.replay.ubuntu });
  assert.equal(Object.isFrozen(config.replay.ubuntu), true);
  for (const [name, value] of Object.entries(config.replay.ubuntu)) {
    const replay = { ...config.replay, ubuntu: { ...config.replay.ubuntu,
      [name]: typeof value === 'number' ? value + 1 : 'after the block' } };
    assert.match(validateConfig({ ...config, replay }).join('\n'), /Ubuntu limits/, name);
  }
});

test('accepts exact Ubuntu limits and refuses each individual stability violation', () => {
  const quiet = { loadPerCpu: 8 / cpus796.length, maxForeignProcessCpu: 20, totalForeignCpu: 80,
    dockerPinned: true, foreignContainers: [], missingContainers: [], hostProblems: [] };
  assert.equal(judgeQuietUbuntu(quiet), true);
  for (const change of [
    { loadPerCpu: 8.01 / cpus796.length }, { maxForeignProcessCpu: 20.01 }, { totalForeignCpu: 80.01 },
    { dockerPinned: false }, { foreignContainers: ['foreign'] }, { missingContainers: ['missing'] },
    { hostProblems: ['not on AC power'] }, { totalForeignCpu: NaN }, { maxForeignProcessCpu: -1 },
  ]) assert.equal(judgeQuietUbuntu({ ...quiet, ...change }), false, JSON.stringify(change));
});

const db = '/fukulow796.slice/docker-db.scope';
const client = '/fukulow796.slice/docker-client.scope';
const processRow = (pid: number, command: string, ticks: number, extra = {}) =>
  ({ pid, command, ticks, start: 1, parent: 1, cgroup: '/system.slice', ...extra });

function fakeSampler(rows: (scan: number) => ReturnType<typeof processRow>[]) {
  let now = 0;
  let scan = 0;
  const events: [string, number][] = [];
  const budget = { now: () => now, deadline: Infinity };
  const sampler = ubuntuSampler(100, [20, 30], async at => {
    events.push(['host checks', now]);
    assert.equal(at, now - 5);
    now += 200;
    return { cgroups: [db, client], state: { load: [0, 0, 0], hostCpus: 16, loadPerCpu: 0, thermal: {},
      dockerInfo: {}, dockerPinned: true, foreignContainers: [], missingContainers: [], hostProblems: [] } };
  }, {
    scan(): ProcessSnapshot {
      events.push(['scan', now]);
      const ownTicks = scan * 800;
      const processes = [processRow(20, 'launcher', ownTicks), processRow(30, 'runner', ownTicks, { parent: 20 }),
        processRow(4, 'sampler', ownTicks, { parent: 20 }), processRow(5, 'docker', ownTicks, { parent: 30 }),
        processRow(6, 'psql', ownTicks, { cgroup: db }), processRow(7, 'pgbench', ownTicks, { cgroup: client }),
        processRow(8, 'dockerd', ownTicks), processRow(9, 'containerd', ownTicks), ...rows(scan++)];
      const at = now;
      now += 5;
      return { at, monoMs: at, scanEndMs: now, bootTicks: Math.floor(at / 10), rows: new Map(processes.map(p => [p.pid, p])) };
    },
    async delay(ms) { events.push(['wait', now]); now += ms; },
  });
  return { sampler, budget, events, advance: (at: number) => { assert.ok(at >= now); now = at; } };
}

test('opens a fresh block scan and excludes CPU spent before the opening SQL observation', async () => {
  const { sampler, budget, events, advance } = fakeSampler(scan => [processRow(40, 'journald', [0, 0, 40, 40, 80, 92][scan]),
    processRow(2, 'kthreadd', 0, { parent: 0, cgroup: '/' }),
    processRow(50, 'ksoftirqd/0', scan * 800, { parent: 2, cgroup: '/' })]);
  await sampler.capture(budget);
  const accepted = await sampler.capture(budget);
  assert.equal(accepted.quiet, true);
  assert.equal(accepted.hostChecksMs, 200);
  assert.deepEqual(events.splice(0), [
    ['scan', 0], ['wait', 5], ['scan', 505], ['host checks', 510],
    ['scan', 710], ['wait', 715], ['scan', 1215], ['host checks', 1220],
  ]);
  advance(1600);
  sampler.captureStart(budget, accepted);
  const startedAt = 1625; // Opening SQL is finished.
  advance(startedAt);
  advance(11_600); // Closing SQL is finished.
  const closed = sampler.captureEnd(budget, startedAt);
  assert.deepEqual(events, [['scan', 1600], ['scan', 11_600]]);
  const end = await closed;
  assert.equal(end.hostChecksMs, 200);
  assert.deepEqual(events.at(-1), ['host checks', 11_605]);
  assert.deepEqual(end.processCpu, { kind: 'block', startedAt, leadInMs: 25, intervalMs: 10_000, clockTicksPerSecond: 100,
    from: { at: 1600, monoMs: 1600, scanEndMs: 1605 }, to: { at: 11_600, monoMs: 11_600, scanEndMs: 11_605 },
    vanishedForeign: 0, unmatchedForeign: 0 });
  assert.deepEqual(end.busiestForeignProcesses, [{ pid: 40, command: 'journald', cpu: 1.2 }]);
  assert.equal(end.totalKernelCpu, 80);
  assert.deepEqual(end.busiestKernelThreads[0], { pid: 50, command: 'ksoftirqd/0', cpu: 80 });
  assert.equal(end.quiet, true); // The same 120 ms of CPU would be 24% in a 500 ms interval.
});

test('fails the end verdict on sustained foreign CPU and distinguishes a reused PID across the block', async () => {
  const { sampler, budget, advance } = fakeSampler(scan => scan < 3
    ? [processRow(40, 'old', 2000), processRow(41, 'sshd', 200)]
    : [processRow(40, 'new', 15, { start: 101 }), processRow(41, 'sshd', 550)]);
  const accepted = await sampler.capture(budget);
  advance(1000);
  sampler.captureStart(budget, accepted);
  advance(11_000);
  const end = await sampler.captureEnd(budget, 1005);
  assert.equal(end.quiet, false);
  assert.equal(end.processCpu.vanishedForeign, 1);
  assert.deepEqual(end.busiestForeignProcesses, [{ pid: 41, command: 'sshd', cpu: 35 }, { pid: 40, command: 'new', cpu: 1.5 }]);
});

test('requires the current accepted quiet sample to open the block and requires a separate opening scan to close', async () => {
  const { sampler, budget, events } = fakeSampler(scan => [processRow(40, 'sshd', scan >= 3 ? 50 : 0)]);
  assert.throws(() => sampler.captureStart(budget, undefined), /INVALID.*missing accepted quiet baseline/);
  assert.deepEqual(events, []);
  const quiet = await sampler.capture(budget);
  await assert.rejects(sampler.captureEnd(budget, budget.now()), /INVALID.*missing block opening scan/);
  const busy = await sampler.capture(budget);
  assert.equal(quiet.quiet, true);
  assert.equal(busy.quiet, false);
  assert.throws(() => sampler.captureStart(budget, quiet), /INVALID.*missing accepted quiet baseline/);
});

const pinned = { NCPU: 16, MemTotal: 32 * 1024 ** 3, Architecture: 'x86_64', OperatingSystem: 'Ubuntu 26.04',
  driver: 'systemd', version: '2', security: ['name=seccomp,profile=builtin'] };

test('requires native rootful Ubuntu Docker, cgroup v2 and constant resources', () => {
  assert.equal(dockerPinnedUbuntu(pinned, pinned), true);
  for (const change of [
    { NCPU: 4 }, { MemTotal: pinned.MemTotal - 1 }, { OperatingSystem: 'Docker Desktop' }, { Architecture: 'aarch64' },
    { driver: 'cgroupfs' }, { version: '1' }, { security: ['name=rootless'] }, { security: ['name=userns'] },
  ]) assert.equal(dockerPinnedUbuntu(pinned, { ...pinned, ...change }), false, JSON.stringify(change));
  assert.equal(dockerPinnedUbuntu({ ...pinned, NCPU: 0 }, { ...pinned, NCPU: 0 }), false);
  assert.equal(dockerPinnedUbuntu({ ...pinned, MemTotal: 0 }, { ...pinned, MemTotal: 0 }), false);
  assert.equal(localSocketPath('unix:///var/run/docker.sock'), '/var/run/docker.sock');
  for (const endpoint of ['tcp://localhost:2375', 'ssh://host', 'unix://relative', ''])
    assert.throws(() => localSocketPath(endpoint), /local Unix Docker socket/);
});

test('rejects unknown and missing running containers with exact full IDs', () => {
  const app = 'a'.repeat(64);
  const db = 'b'.repeat(64);
  const client = 'c'.repeat(64);
  const known = [app, db, client];
  assert.deepEqual(containerDifferences(known, [app, db, client]), { foreignContainers: [], missingContainers: [] });
  const foreign = app.slice(0, 12) + 'd'.repeat(52);
  assert.deepEqual(containerDifferences(known, [foreign, db, client]), { foreignContainers: [foreign], missingContainers: [app] });
});

test('refreshes Docker configuration at point boundaries and lists containers once per sample', async () => {
  const app = 'a'.repeat(64);
  const db = 'b'.repeat(64);
  const foreign = 'f'.repeat(64);
  let placement = [app, db].map((id, index) => ({
    name: id, role: 'server' as const, expected: sets796.server,
    identity: { id, pid: index + 5, start: 100, cgroup: `/fukulow796.slice/docker-${id}.scope` },
  }));
  let running = [app, db];
  let memory = pinned.MemTotal;
  let load = 0;
  let online = true;
  let platformProfile = 'performance';
  const power = () => ({ logicalCpus: 16, governors: { performance: cpus796 }, boost: '0',
    policyBoost: { '0': cpus796 }, ac: [{ supply: 'AC', online }] });
  const calls: string[] = [];
  const endpoint = 'unix:///docker.sock';
  const checks = ubuntuHostChecks([{ app: app.slice(0, 12), db }], 1, () => {}, {
    async readDockerBoundary() {
      calls.push('Docker boundary');
      return { endpoint, socket: { path: localSocketPath(endpoint), dev: 1, ino: 1 }, info: { ...pinned, MemTotal: memory } };
    },
    verifyDockerSocket() {},
    async runningContainers(path) {
      assert.equal(path, localSocketPath(endpoint));
      calls.push('container list');
      return running;
    },
    async readArmPlacement() { calls.push('inspect placement'); return placement; },
    readPinnedArmPlacement(entries) { calls.push('live placement'); return [...entries]; },
    async readHostRecord(): Promise<HostRecord> {
      return { ...power(), platformProfile, at: '', platform: 'linux', kernel: '', cpuModel: null, energyPreference: null, maxFrequencyKHz: null,
        powerProfile: 'performance', memoryBytes: pinned.MemTotal, meminfoKiB: null, swappiness: null, loadAverage: [],
        temperaturesC: null, fanControl: null, fansRpm: null, disk: null, docker: null, snapHold: 'absent',
        updateUnits: [...updateUnits, ...timerServices].map(unit => ({ unit, enabled: 'disabled', active: 'inactive' })),
        sleepUnits: sleepUnits.map(unit => ({ unit, enabled: 'masked', active: 'inactive' })) };
    },
    readHostPlacement: () => ({ host: { measured: measuredCpus, coordinator: sets796.housekeeping, housekeeping: {}, problem: undefined },
      processes: [], problem: undefined }),
    loadavg: () => [load, 0, 0],
    linuxPowerSettings: power,
    thermalSample: at => ({ at: at.toISOString(), avgFreqKHz: [], temperaturesC: null, fansRpm: null }),
  });
  const budget = { now: () => 0, deadline: 1000 };
  assert.equal((await checks.capturePoint(budget, 'start')).valid, true);
  assert.deepEqual(calls.splice(0), ['Docker boundary', 'inspect placement', 'container list']);
  assert.deepEqual((await checks.observe(0, budget)).cgroups, placement.map(entry => entry.identity.cgroup));
  assert.deepEqual(calls.splice(0), ['container list', 'live placement']);

  const host = { name: 'Ubuntu' as const, capturePoint: checks.capturePoint,
    capture: async () => assert.fail(), captureStart: () => assert.fail(), captureEnd: async () => assert.fail() };
  for (const boundary of ['start', 'end'] as const) {
    platformProfile = boundary === 'start' ? 'balanced' : 'performance';
    await assert.rejects(withReplayHostChecks(host, (name, record) => {
      if (name === (boundary === 'start' ? 'host-initial' : 'host-final')) {
        assert.deepEqual((record as { hostProblems: string[] }).hostProblems,
          ['platform profile is balanced, required performance']);
      }
    }, async () => {
      assert.equal(boundary, 'end');
      platformProfile = 'balanced';
    }), { message: `INVALID Ubuntu host conditions at replay point ${boundary}` });
  }
  platformProfile = 'performance';
  calls.length = 0;

  memory--;
  load = 9;
  online = false;
  running = [db, foreign];
  const { state } = await checks.observe(0, budget);
  assert.equal(state.dockerInfo.MemTotal, pinned.MemTotal);
  assert.equal(state.dockerPinned, true);
  assert.deepEqual(state.foreignContainers, [foreign]);
  assert.deepEqual(state.missingContainers, [app]);
  assert.equal(state.loadPerCpu, 9 / 16);
  assert.deepEqual(state.hostProblems, ['not on AC power']);
  assert.deepEqual(calls.splice(0), ['container list', 'live placement']);

  running = [app, db];
  online = true;
  const end = await checks.capturePoint(budget, 'end');
  assert.equal(end.dockerInfo.MemTotal, memory);
  assert.equal(end.dockerPinned, false);
  assert.equal(end.valid, false);
  assert.deepEqual(calls.splice(0), ['Docker boundary', 'inspect placement', 'container list']);
  const [first, second] = placement;
  placement = [{ ...first, identity: { ...first.identity, pid: first.identity.pid + 1 } }, second];
  await assert.rejects(checks.capturePoint(budget, 'end'), /arm process identity changed/);
});

test('checks the launcher marker path, session and job', () => {
  const marker = '/measurement/runs/HOST-BUSY';
  const env = { FUKULOW_HOST_BUSY: marker, FUKULOW_LAUNCH_SESSION: 's', FUKULOW_LAUNCH_JOB: 'job' };
  const read = (path: string) => {
    assert.equal(path, marker);
    return formatHostBusy('queue', ['job'], new Date(0), 's');
  };
  assert.deepEqual(ubuntuClaim(env, read), { marker, session: 's', job: 'job' });
  for (const change of [{ FUKULOW_HOST_BUSY: 'runs/HOST-BUSY' }, { FUKULOW_HOST_BUSY: '/measurement/HOST-BUSY' },
    { FUKULOW_HOST_BUSY: '/measurement/runs/other' }, { FUKULOW_LAUNCH_SESSION: 'old' }, { FUKULOW_LAUNCH_JOB: 'other' }])
    assert.throws(() => ubuntuClaim({ ...env, ...change }, read), /launcher.*HOST-BUSY/);
  assert.throws(() => ubuntuClaim(env, () => 'unrelated claim\n'), /launcher.*HOST-BUSY/);
});

test('requires exact housekeeping and measured sets, plus the live pgbench affinity', () => {
  const housekeeping = sets796.housekeeping;
  const host = { measured: measuredCpus, coordinator: housekeeping, housekeeping: { 'user.slice': housekeeping }, problem: undefined };
  const node = { effective: housekeeping, threads: [housekeeping, housekeeping] };
  assert.equal(housekeepingProblem(host, [node, node]), undefined);
  for (const change of [{ effective: [0] }, { threads: [] }, { threads: [sets796.server, housekeeping] }])
    assert.match(housekeepingProblem(host, [node, { ...node, ...change }]) ?? '', /affinities/);
  assert.match(housekeepingProblem({ ...host, measured: [] }, [node]) ?? '', /CPU sets/);
  assert.match(housekeepingProblem({ ...host, problem: 'docker cpuset mismatch' }, [node]) ?? '', /CPU sets/);
  assert.deepEqual(pgbenchPlacement('Cpus_allowed_list:\t1,3,5,9,11,13\n'), { cpus: sets796.client, matches: true });
  assert.equal(pgbenchPlacement('Cpus_allowed_list:\t1\n').matches, false);
  assert.equal(pgbenchPlacement('').matches, false);
});

test('reads the nearest cpuset exposed above a session scope without masking read errors', () => {
  const cgroup = '/user.slice/user-1000.slice/session-1.scope';
  const reading = (file: string) => {
    if (file === '/sys/fs/cgroup/user.slice/cpuset.cpus.effective') return '0,7,8,15\n';
    if (file === '/sys/fs/cgroup/cpuset.cpus.effective') assert.fail('Skipped the nearest cpuset');
    throw Object.assign(new Error(file), { code: 'ENOENT' });
  };
  assert.deepEqual(effectiveHostCpus(cgroup, reading), { effective: sets796.housekeeping, effectiveCgroup: '/user.slice' });
  assert.throws(() => effectiveHostCpus(cgroup, file => {
    if (!file.includes('session-1.scope')) assert.fail('Fell back past a permission error');
    throw Object.assign(new Error('cpuset unreadable'), { code: 'EACCES' });
  }), /cpuset unreadable/);
});
