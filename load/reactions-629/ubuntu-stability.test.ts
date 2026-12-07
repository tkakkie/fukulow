import assert from 'node:assert/strict';
import test from 'node:test';
import { cpus796, measuredCpus, sets796 } from '../harness-core/frequency-layout.ts';
import { formatHostBusy } from '../launcher/host-busy.ts';
import { config } from './config.ts';
import { hostProfile } from './host-profile.ts';
import type { ProcessSnapshot } from './linux-process-cpu.ts';
import { ubuntuClaim } from './ubuntu-claim.ts';
import { housekeepingProblem } from './ubuntu-placement.ts';
import { pgbenchPlacement } from './ubuntu-refill.ts';
import { containerDifferences, dockerPinnedUbuntu, judgeQuietUbuntu, localSocketPath, ubuntuSampler } from './ubuntu-stability.ts';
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
  const sampler = ubuntuSampler(100, [2, 3], async at => {
    events.push(['host checks', now]);
    assert.equal(at, now - 5);
    now += 200;
    return { cgroups: [db, client], state: { load: [0, 0, 0], hostCpus: 16, loadPerCpu: 0, thermal: {},
      dockerInfo: {}, dockerPinned: true, foreignContainers: [], missingContainers: [], hostProblems: [] } };
  }, {
    scan(): ProcessSnapshot {
      events.push(['scan', now]);
      const ownTicks = scan * 800;
      const processes = [processRow(2, 'launcher', ownTicks), processRow(3, 'runner', ownTicks, { parent: 2 }),
        processRow(4, 'sampler', ownTicks, { parent: 2 }), processRow(5, 'docker', ownTicks, { parent: 3 }),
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

test('uses the accepted closing scan through the block and starts all host checks after each closing scan', async () => {
  const { sampler, budget, events, advance } = fakeSampler(scan => [processRow(40, 'journald', scan === 4 ? 12 : 0)]);
  await sampler.capture(budget);
  const accepted = await sampler.capture(budget);
  assert.equal(accepted.quiet, true);
  assert.deepEqual(events.splice(0), [
    ['scan', 0], ['wait', 5], ['scan', 505], ['host checks', 510],
    ['scan', 710], ['wait', 715], ['scan', 1215], ['host checks', 1220],
  ]);
  const startedAt = 1600;
  advance(startedAt);
  advance(11_215); // Closing SQL is finished. Log reads or cool-down could start as soon as captureEnd yields.
  const closed = sampler.captureEnd(budget, accepted, startedAt);
  assert.deepEqual(events, [['scan', 11_215], ['host checks', 11_220]]);
  const end = await closed;
  assert.deepEqual(end.processCpu, { kind: 'block', startedAt, leadInMs: 385, intervalMs: 10_000, clockTicksPerSecond: 100,
    from: accepted.processCpu.to, to: { at: 11_215, monoMs: 11_215, scanEndMs: 11_220 },
    vanishedForeign: 0, unmatchedForeign: 0 });
  assert.deepEqual(end.busiestForeignProcesses, [{ pid: 40, command: 'journald', cpu: 1.2 }]);
  assert.equal(end.quiet, true); // The same 120 ms of CPU would be 24% in a 500 ms interval.
});

test('fails the end verdict on sustained foreign CPU and distinguishes a reused PID across the block', async () => {
  const { sampler, budget, advance } = fakeSampler(scan => scan < 2
    ? [processRow(40, 'old', 2000), processRow(41, 'sshd', 200)]
    : [processRow(40, 'new', 15, { start: 101 }), processRow(41, 'sshd', 550)]);
  const accepted = await sampler.capture(budget);
  advance(10_505);
  const end = await sampler.captureEnd(budget, accepted, 1000);
  assert.equal(end.quiet, false);
  assert.equal(end.processCpu.vanishedForeign, 1);
  assert.deepEqual(end.busiestForeignProcesses, [{ pid: 41, command: 'sshd', cpu: 35 }, { pid: 40, command: 'new', cpu: 1.5 }]);
});

test('rejects end captures without the current accepted quiet scan as INVALID', async () => {
  const { sampler, budget, events } = fakeSampler(scan => [processRow(40, 'sshd', scan >= 3 ? 50 : 0)]);
  await assert.rejects(sampler.captureEnd(budget, undefined, 1), /INVALID.*missing accepted quiet baseline/);
  assert.deepEqual(events, []);
  const quiet = await sampler.capture(budget);
  const busy = await sampler.capture(budget);
  assert.equal(quiet.quiet, true);
  assert.equal(busy.quiet, false);
  await assert.rejects(sampler.captureEnd(budget, quiet, budget.now()), /INVALID.*missing accepted quiet baseline/);
});

test('requires native rootful Ubuntu Docker, cgroup v2 and constant resources', () => {
  const pinned = { NCPU: 16, MemTotal: 32 * 1024 ** 3, Architecture: 'x86_64', OperatingSystem: 'Ubuntu 26.04',
    driver: 'systemd', version: '2', security: ['name=seccomp,profile=builtin'] };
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

test('rejects unknown and missing running containers with exact full IDs or Compose short IDs', () => {
  const app = 'a'.repeat(64);
  const db = 'b'.repeat(64);
  const client = 'c'.repeat(64);
  const known = [app.slice(0, 12), db, client];
  assert.deepEqual(containerDifferences(known, [app, db, client]), { foreignContainers: [], missingContainers: [] });
  const foreign = 'd'.repeat(64);
  assert.deepEqual(containerDifferences(known, [app, db, foreign]), { foreignContainers: [foreign], missingContainers: [client] });
});

test('checks the launcher marker path, session and job', () => {
  const marker = '/repo/runs/HOST-BUSY';
  const env = { FUKULOW_HOST_BUSY: marker, FUKULOW_LAUNCH_SESSION: 's', FUKULOW_LAUNCH_JOB: 'job' };
  const read = () => formatHostBusy('queue', ['job'], new Date(0), 's');
  assert.deepEqual(ubuntuClaim(marker, env, read), { marker, session: 's', job: 'job' });
  for (const change of [{ FUKULOW_HOST_BUSY: '/other/runs/HOST-BUSY' }, { FUKULOW_LAUNCH_SESSION: 'old' }, { FUKULOW_LAUNCH_JOB: 'other' }])
    assert.throws(() => ubuntuClaim(marker, { ...env, ...change }, read), /launcher.*HOST-BUSY/);
  assert.throws(() => ubuntuClaim(marker, env, () => 'unrelated claim\n'), /launcher.*HOST-BUSY/);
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
