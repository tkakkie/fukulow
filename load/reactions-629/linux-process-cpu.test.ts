import assert from 'node:assert/strict';
import test from 'node:test';
import { isOwnProcess, parseProcessStat, poolCpuIntervals, processCpu, unifiedCgroup, type ProcessSnapshot } from './linux-process-cpu.ts';

test('parses Linux stat field offsets, including embedded closing parentheses in comm', () => {
  const fields = Array(26).fill('0');
  fields[0] = '21';
  fields[10] = '101';
  fields[11] = '33';
  fields[12] = '900'; // Reaped children do not belong in the process's own total.
  fields[18] = '1234567';
  const line = `90 (name ) with\nspaces) S ${fields.join(' ')}\n`;
  assert.deepEqual(parseProcessStat(line), { pid: 90, parent: 21, ticks: 134, start: 1234567, command: 'name ) with\nspaces' });
  assert.throws(() => parseProcessStat('90 (wrong) S 5'), /invalid|parse/i);
  assert.throws(() => parseProcessStat(line.replace('101', '-101')), /counters/);
  assert.equal(unifiedCgroup('0::/fukulow796.slice/docker-container.scope\n'), '/fukulow796.slice/docker-container.scope');
  assert.throws(() => unifiedCgroup('4:cpu:/docker/container'), /cgroup v2/);
});

const row = (pid: number, start: number, ticks: number, extra = {}) =>
  ({ pid, start, ticks, parent: 1, command: 'worker', cgroup: '/user.slice', ...extra });
const rows = (...items: ReturnType<typeof row>[]) => new Map(items.map(item => [item.pid, item]));
const arm = '/fukulow796.slice/docker-arm.scope';

test('owns the launcher tree, exact arm cgroups and Docker infrastructure', () => {
  const launcher = row(2, 1, 0);
  const runner = row(3, 2, 0, { parent: 2 });
  const cases = [
    [launcher, true],
    [runner, true],
    [row(4, 3, 0, { parent: 3 }), true],
    [row(5, 10, 0, { cgroup: arm }), true],
    [row(6, 10, 0, { cgroup: arm + '/subgroup' }), true],
    [row(7, 10, 0, { cgroup: arm + '-other' }), false],
    [row(8, 10, 0, { command: 'dockerd' }), true],
    [row(9, 10, 0, { command: 'containerd' }), true],
    [row(10, 10, 0, { command: 'containerd-shim' }), true],
    [row(11, 10, 0, { command: 'docker-proxy' }), true],
    [row(12, 10, 0, { command: 'docker' }), false],
    [row(13, 10, 0, { command: 'pgbench' }), false],
    [row(14, 1, 0, { parent: 3 }), false], // A newer process with the old parent's PID.
    [row(15, 10, 0, { parent: 15 }), false],
    [row(16, 10, 0, { command: 'shim-helper', parent: 9 }), true],
    [row(17, 10, 0, { command: 'runc', parent: 10 }), true],
    [row(18, 10, 0, { command: 'runc', parent: 16 }), true],
    [row(19, 10, 0, { command: 'runc' }), false],
  ] as const;
  const table = rows(...cases.map(([item]) => item));
  for (const [item, expected] of cases)
    assert.equal(isOwnProcess(item, table, new Map([[2, 1], [3, 2]]), [arm]), expected, JSON.stringify(item));
  assert.equal(isOwnProcess(launcher, table, new Map([[2, 9]]), []), false);
});

const snap = (monoMs: number, bootTicks: number, ...items: ReturnType<typeof row>[]): ProcessSnapshot =>
  ({ at: monoMs, monoMs, scanEndMs: monoMs, bootTicks, rows: rows(...items) });

test('uses elapsed monotonic time and CLK_TCK, keeping starts, exits and reused PIDs distinct', () => {
  const before = snap(100, 500, row(2, 10, 300), row(3, 20, 1000), row(4, 100, 77),
    row(8, 110, 17, { cgroup: arm }), row(10, 200, 400, { command: 'dockerd' }));
  const after = snap(1350, 750, row(2, 10, 350), row(3, 600, 25), row(5, 675, 10),
    row(6, 490, 300), row(8, 110, 215, { cgroup: arm }), row(10, 200, 500, { command: 'dockerd' }));
  assert.deepEqual(processCpu(before, after, 200, new Map(), [arm]), {
    foreign: [{ pid: 2, command: 'worker', cpu: 20 }, { pid: 3, command: 'worker', cpu: 10 },
      { pid: 5, command: 'worker', cpu: 4 }],
    kernel: [], vanishedForeign: 2, unmatchedForeign: 1, intervalMs: 1250,
  });
  assert.throws(() => processCpu(after, before, 200, new Map(), []), /interval/);
  assert.throws(() => processCpu(before, after, 0, new Map(), []), /clock tick/);
  assert.throws(() => processCpu(before, snap(1350, 750, row(2, 10, 299)), 200, new Map(), []), /backwards/);
});

test('attributes the kthreadd tree separately from userspace commands with kernel-like names', () => {
  const tree = (ticks: number) => [row(2, 1, 0, { parent: 0, command: 'kthreadd', cgroup: '/' }),
    row(30, 2, ticks, { parent: 2, command: 'kworker/0:1', cgroup: '/' }),
    row(31, 3, ticks, { parent: 30, command: 'worker', cgroup: '/' }),
    row(32, 4, ticks, { command: 'ksoftirqd/0', cgroup: '/' })];
  const result = processCpu(snap(0, 500, ...tree(10), row(33, 5, 10, { parent: 2 })),
    snap(1000, 600, ...tree(50), row(34, 505, 20, { parent: 2 })), 100, new Map(), []);
  assert.deepEqual(result.kernel.map(({ pid, cpu }) => [pid, cpu]), [[30, 40], [31, 40], [34, 20], [2, 0]]);
  assert.deepEqual(result.foreign, [{ pid: 32, command: 'ksoftirqd/0', cpu: 40 }]);
  assert.equal(result.vanishedForeign, 0);
});

test('keeps ticks visible when a process changes from own to foreign', () => {
  const before = snap(0, 500, row(9, 120, 10, { cgroup: arm }));
  const after = snap(1000, 600, row(9, 120, 25));
  assert.equal(processCpu(before, after, 100, new Map(), [arm]).foreign[0].cpu, 15);
});

test('pools ticks over both scan intervals, excluding idle time and distinguishing reused PIDs', () => {
  const cpu = (a: ProcessSnapshot, b: ProcessSnapshot) => processCpu(a, b, 100, new Map(), [], true);
  const before = snap(0, 500, row(10, 5, 100), row(11, 5, 10));
  const first = cpu(before, snap(1000, 600, row(10, 5, 130), row(11, 5, 25)));
  const second = cpu(snap(5000, 1000, row(10, 5, 430), row(11, 900, 10)),
    snap(8000, 1300, row(10, 5, 450), row(11, 900, 65)));
  const pooled = poolCpuIntervals([first.ticks!, second.ticks!]);
  const unsplit = cpu(before, snap(4000, 900, row(10, 5, 150), row(11, 5, 25), row(12, 700, 55)));
  assert.equal(pooled.intervalMs, unsplit.intervalMs);
  assert.deepEqual(pooled.foreign.map(({ cpu }) => cpu), unsplit.foreign.map(({ cpu }) => cpu));
  assert.deepEqual(pooled.foreign.map(({ pid }) => pid), [11, 10, 11]);
});
