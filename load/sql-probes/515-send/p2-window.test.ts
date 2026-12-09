import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import type { Stack } from '../../slice5/stack.ts';
import { startWaitSampler } from './p2-waits.ts';
import { repeatWindow } from './p2-window.ts';

function mockPsql(t: TestContext, samples: number, exitCode = 0, stderr = '', pendingTicks = 0) {
  const events: string[] = [];
  t.mock.method(childProcess, 'spawn', (file: string, args: string[], options: { stdio: string[] }) => {
    assert.equal(file, 'docker');
    assert.ok(args.includes('psql'));
    assert.ok(args.some(arg => arg.includes('"$$"; exec "$@"')));
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    child.stdin.on('data', (input: Buffer) => {
      if (input.toString().includes('pg_backend_pid()')) {
        if (exitCode !== 0) child.stdin.end();
        else child.stdout.write('client-pid:101\nbackend-pid:102\n');
        return;
      }
      if (events.includes('sample')) return;
      events.push('sample');
      for (let i = 0; i < samples; i++) {
        child.stdout.write(JSON.stringify({ at: 10 * i, backends: [] }) + '\n');
        if (i === 0 && pendingTicks) setImmediate(() => {
          for (let tick = 0; tick <= pendingTicks; tick++) t.mock.timers.tick(10);
          child.stdout.write('{"at":40,"backends":[]}\n');
        });
      }
    });
    child.stdin.once('finish', () => {
      events.push('close');
      child.stdout.end();
      child.stderr.write(stderr);
      child.stderr.end();
      child.emit('close', exitCode);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return events;
}

function windowWithMockHost(t: TestContext, rehearsal = false) {
  const taskStat = Array.from({ length: 20 }, (_, i) => i === 0 ? 'S' : '1').join(' ');
  const files: Record<string, string> = {
    '/proc/stat': '',
    '/sys/fs/cgroup/app/cgroup.threads': '11',
    '/sys/fs/cgroup/postgres/cgroup.threads': '12',
    '/proc/11/stat': `11 (app) ${taskStat}`,
    '/proc/12/stat': `12 (postgres) ${taskStat}`,
    '/proc/11/schedstat': '1000 0 3',
    '/proc/12/schedstat': '1000 0 3',
    '/proc/11/status': 'NSpid:\t11\t1',
    '/proc/12/status': 'NSpid:\t12\t1',
    '/proc/sys/kernel/sched_schedstats': '0',
    '/sys/class/hwmon/hwmon0/name': 'k10temp',
    '/sys/class/hwmon/hwmon0/temp1_input': '40000',
    '/sys/class/hwmon/hwmon0/temp1_label': 'Tctl',
  };
  let runtime = 1000;
  t.mock.method(fs, 'existsSync', (path: string) => path in files);
  t.mock.method(fs, 'readFileSync', (path: string) => path.endsWith('/schedstat') ? `${runtime += 1000} 0 3` : files[path] ?? '');
  t.mock.method(fs, 'readdirSync', (path: string) => path === '/sys/class/hwmon' ? ['hwmon0'] : ['temp1_input']);
  syncBuiltinESMExports();

  const stack = { db: 'test', sql(query: string) {
    assert.ok(query.includes('pg_stat_io'));
    return '{"io":[{"object":"wal"}],"wal":{"stats_reset":"before"}}';
  } } as Stack;
  const saved = new Map<string, unknown>();
  const window = repeatWindow('test', stack, (name, value) => saved.set(name, value), { app: '/app', postgres: '/postgres' }, rehearsal);
  window.startDrain();
  return { window, saved };
}

function mockCpuReads(t: TestContext, events: string[], read: (after: boolean) => string) {
  let reads = 0;
  t.mock.method(childProcess, 'execFileSync', (file: string, args: string[]) => {
    assert.equal(file, 'docker');
    assert.deepEqual(args, ['exec', 'test', 'cat', '/proc/101/stat', '/proc/101/schedstat', '/proc/102/stat', '/proc/102/schedstat']);
    const after = reads++ !== 0;
    events.push(after ? 'cpu-after' : 'cpu-before');
    return read(after);
  });
  syncBuiltinESMExports();
}

test('a client error before onStart survives wait sampler cleanup with or without a full series', async t => {
  for (const samples of [1, 2]) {
    await t.test(`${samples} wait samples`, async t => {
      const events = mockPsql(t, samples);
      mockCpuReads(t, events, () => '');
      const { window } = windowWithMockHost(t);
      const failure = new Error('client launch failed');
      await assert.rejects(window.sample(async () => { throw failure; }), error => error === failure);
    });
  }
});

test('a failed companion psql reports only the bounded stderr tail', async t => {
  mockPsql(t, 0, 1, 'old output\n' + 'x'.repeat(5000) + '\npsql: connection refused\n');
  await assert.rejects(startWaitSampler({ db: 'test' } as Stack), error => {
    assert.ok(error instanceof Error);
    const [summary, ...detail] = error.message.split('\n');
    assert.match(summary, /P2 wait-event sampler failed: companion psql exited 1/);
    assert.ok(detail.join('\n').length <= 4096);
    assert.ok(!error.message.includes('old output'));
    assert.match(error.message, /psql: connection refused$/);
    return true;
  });
});

test('a complete wait sample series still requires the measured client start marker', async t => {
  const events = mockPsql(t, 2);
  mockCpuReads(t, events, () => '');
  const { window } = windowWithMockHost(t);
  await assert.rejects(window.sample(async () => {}), /measured client start marker missing/);
});

test('wait sampling counts timer ticks skipped while the preceding query is pending', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const events = mockPsql(t, 1, 0, '', 3);
  const stat = (pid: number, comm: string) => `${pid} (${comm}) S ${'1 '.repeat(19)}`;
  mockCpuReads(t, events, after => [
    stat(101, 'psql'), `${after ? 3_000_000 : 1_000_000} 0 3`,
    stat(102, 'postgres'), `${after ? 5_000_000 : 2_000_000} 0 3`,
  ].join('\n'));
  const sampler = await startWaitSampler({ db: 'test' } as Stack);
  await new Promise<void>(resolve => setImmediate(resolve));
  const { summary, cpu } = await sampler.stop();
  assert.equal(summary.skippedTicks, 3);
  assert.equal(summary.maxGapMs, 40);
  assert.deepEqual(cpu, { status: 'available', psqlCpuMs: 2, backendCpuMs: 3 });
  assert.deepEqual(events, ['cpu-before', 'sample', 'cpu-after', 'close']);
});

for (const rehearsal of [true, false]) {
  test(`unavailable wait-sampler CPU counters ${rehearsal ? 'fail the rehearsal' : 'are record-only in probe mode'}`, async t => {
    const events = mockPsql(t, 2);
    mockCpuReads(t, events, () => { throw new Error('permission denied reading schedstat'); });
    const { window, saved } = windowWithMockHost(t, rehearsal);
    const run = () => window.sample(async () => {
      window.mark('measuredStart');
      return 'client completed';
    });
    if (rehearsal) await assert.rejects(run(), /P2 rehearsal wait-sampler CPU unavailable: Before sampling: permission denied/);
    else assert.equal(await run(), 'client completed');
    assert.deepEqual((saved.get('wait-events.json') as { cpu: unknown }).cpu,
      { status: 'unavailable', reason: 'Before sampling: permission denied reading schedstat' });
    assert.ok(saved.has('instrument-after.json'));
    assert.deepEqual(events, ['cpu-before', 'sample', 'cpu-after', 'close']);
  });
}
