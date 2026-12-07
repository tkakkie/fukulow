import assert from 'node:assert/strict';
import test from 'node:test';
import { isOwnProcess, parseProcessStat, processCpu, unifiedCgroup, type ProcessSnapshot } from './linux-process-cpu.ts';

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
    vanishedForeign: 2, unmatchedForeign: 1, intervalMs: 1250,
  });
  assert.throws(() => processCpu(after, before, 200, new Map(), []), /interval/);
  assert.throws(() => processCpu(before, after, 0, new Map(), []), /clock tick/);
  assert.throws(() => processCpu(before, snap(1350, 750, row(2, 10, 299)), 200, new Map(), []), /backwards/);
});

test('keeps ticks visible when a process changes from own to foreign', () => {
  const before = snap(0, 500, row(9, 120, 10, { cgroup: arm }));
  const after = snap(1000, 600, row(9, 120, 25));
  assert.equal(processCpu(before, after, 100, new Map(), [arm]).foreign[0].cpu, 15);
});
