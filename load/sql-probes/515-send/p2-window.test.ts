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

function mockPsql(t: TestContext, samples: number, exitCode = 0, stderr = '') {
  t.mock.method(childProcess, 'spawn', (file: string, args: string[], options: { stdio: string[] }) => {
    assert.equal(file, 'docker');
    assert.ok(args.includes('psql'));
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    child.stdin.once('data', () => {
      for (let i = 0; i < samples; i++) child.stdout.write(JSON.stringify({ at: i, backends: [] }) + '\n');
      if (exitCode !== 0) child.stdin.end();
    });
    child.stdin.once('finish', () => {
      child.stdout.end();
      child.stderr.write(stderr);
      child.stderr.end();
      child.emit('close', exitCode);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

function windowWithMockHost(t: TestContext) {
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
  t.mock.method(fs, 'existsSync', (path: string) => path in files);
  t.mock.method(fs, 'readFileSync', (path: string) => files[path] ?? '');
  t.mock.method(fs, 'readdirSync', (path: string) => path === '/sys/class/hwmon' ? ['hwmon0'] : ['temp1_input']);
  syncBuiltinESMExports();

  const stack = { db: 'test', sql(query: string) {
    assert.ok(query.includes('pg_stat_io'));
    return '{"io":[{"object":"wal"}],"wal":{"stats_reset":"before"}}';
  } } as Stack;
  const window = repeatWindow('test', stack, () => {}, { app: '/app', postgres: '/postgres' }, false);
  window.startDrain();
  return window;
}

test('a client error before onStart survives wait sampler cleanup with or without a full series', async t => {
  for (const samples of [1, 2]) {
    await t.test(`${samples} wait samples`, async t => {
      mockPsql(t, samples);
      const window = windowWithMockHost(t);
      const failure = new Error('client launch failed');
      await assert.rejects(window.sample(async () => { throw failure; }), error => error === failure);
      if (samples === 2) await assert.rejects(window.sample(async () => {}), /measured client start marker missing/);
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
