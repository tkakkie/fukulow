import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { diagnosticArgs, diagnosticSql, pgDiagnostics, sampleDiagnostics, type SamplerStop } from './pg-diagnostics.ts';
import { diagnosticConnection } from './pg-diagnostics-session.ts';

function setup(reply: (index: number) => string | undefined, skipTo?: number) {
  let requests = 0, closed = 0, now = 0;
  const rows: string[] = [];
  const stops: {path: string; stop: SamplerStop}[] = [];
  const end = new AbortController();
  const connect = () => ({
    read: async () => reply(requests++),
    close: () => { closed++; },
  });
  const create = async () => ({
    write: async (line: string) => { rows.push(line); return {bytesWritten: Buffer.byteLength(line)}; },
    close: async () => { closed++; },
  });
  return {rows, stops, closed: () => closed, requests: () => requests,
    run: () => sampleDiagnostics('client', 'unused', 4, 0, end.signal, connect, create,
      () => now, async ms => { now = Math.max(now + ms, skipTo ?? 0); },
      async (path, stop) => { stops.push({path, stop}); })};
}

test('PostgreSQL diagnostics take one stats-only sample per second with a bounded client session', async () => {
  const args = diagnosticArgs('client');
  for (const bound of ['client', 'PGCONNECT_TIMEOUT=2', '--signal=KILL', '3602s']) assert.ok(args.includes(bound));
  const options = args.find(arg => arg.startsWith('PGOPTIONS='));
  for (const option of ['statement_timeout=50', 'idle_session_timeout=3000', 'default_transaction_read_only=on',
    'work_mem=64kB', 'temp_file_limit=0', 'max_parallel_workers_per_gather=0']) assert.ok(options?.includes(option));
  for (const view of ['pg_stat_activity', 'pg_stat_io', 'pg_stat_wal', 'pg_stat_checkpointer', 'pg_stat_progress_vacuum']) {
    assert.ok(diagnosticSql.includes(view));
  }
  assert.doesNotMatch(diagnosticSql, /\bquery\b|\bmessages\b/s);
  const run = setup(() => '{"waits":[]}');
  assert.deepEqual(await run.run(), {status: 'complete', recorded: 4, skipped: 0});
  assert.deepEqual(run.rows.map(row => JSON.parse(row).monoMs), [0, 1000, 2000, 3000]);
  assert.equal(run.closed(), 2);
});

test('PostgreSQL diagnostics skip missed seconds without issuing a burst', async () => {
  const run = setup(() => '{}', 2500);
  assert.deepEqual(await run.run(), {status: 'complete', recorded: 3, skipped: 1});
  assert.deepEqual(run.rows.map(row => JSON.parse(row).second), [0, 2, 3]);
});

test('PostgreSQL diagnostics retain samples larger than 8 KiB within the SQL and client bound', async () => {
  assert.ok(diagnosticSql.includes(`octet_length(body) <= ${pgDiagnostics.maxRowBytes}`));
  const sample = JSON.stringify({io: Array(79).fill('x'.repeat(140))});
  assert.ok(Buffer.byteLength(sample) > 8 * 1024);
  const run = setup(() => sample);
  assert.deepEqual(await run.run(), {status: 'complete', recorded: 4, skipped: 0});
  assert.equal(JSON.stringify(JSON.parse(run.rows[0]).sample), sample);
});

test('PostgreSQL diagnostic query failure and oversized output stop sampling and close the connection', async () => {
  for (const [reply, status] of [
    [undefined, 'connection or query failed'],
    ['{"data":"' + 'x'.repeat(pgDiagnostics.maxRowBytes) + '"}', 'sample exceeded bounds'],
  ] as const) {
    const run = setup(index => index === 0 ? '{}' : reply);
    assert.deepEqual(await run.run(), {status, recorded: 1, skipped: 0});
    assert.equal(run.requests(), 2);
    assert.equal(run.closed(), 2);
    assert.equal(run.rows.length, 1);
    const [{path, stop}] = run.stops;
    assert.equal(path, 'unused-stop.json');
    assert.deepEqual(stop.lastSample, {second: 0, monoMs: 0, writtenMonoMs: 0});
    assert.deepEqual(stop.lastRequested, {second: 1, monoMs: 1000});
    assert.equal(stop.stoppedMonoMs, 1000);
    assert.equal(stop.reason, reply === undefined ? 'no-sample-returned' : 'invalid-sample-output');
  }
});

test('PostgreSQL diagnostic artifact failure never opens a connection or escapes into the window', async () => {
  const signal = new AbortController().signal;
  let opened = false;
  let stop: SamplerStop | undefined;
  const result = await sampleDiagnostics('client', 'unused', 1, 0, signal, () => {
    opened = true;
    throw new Error('unexpected');
  }, async () => { throw new Error('artifact error'); }, undefined, undefined, async (_path, point) => { stop = point; });
  assert.deepEqual(result, {status: 'artifact I/O failed', recorded: 0, skipped: 0});
  assert.equal(opened, false);
  assert.equal(stop?.reason, 'exception');
  assert.deepEqual(stop?.errors, [{phase: 'open-artifact', error: {name: 'Error', message: 'artifact error', code: undefined}}]);
});

function fakeChild() {
  return Object.assign(new ChildProcess(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill() { return true; },
  });
}

test('the sampler stop artifact captures psql stderr, SQLSTATE, child exit and the last successful sample', async () => {
  const child = fakeChild();
  const stops: SamplerStop[] = [];
  let now = 100;
  let read = 0;
  child.stdin.on('data', () => {
    if (read++ === 0) {
      child.stdout.write('{}\n');
    } else {
      child.stderr.write('ERROR:  57014: canceling statement due to statement timeout\n');
      child.emit('exit', 3, null);
      child.emit('close', 3, null);
    }
  });
  const summary = await sampleDiagnostics('client', 'unused.jsonl', 3, now, new AbortController().signal,
    () => diagnosticConnection([], diagnosticSql, pgDiagnostics, () => child, () => now),
    async () => ({write: async line => ({bytesWritten: Buffer.byteLength(line)}), close: async () => {}}),
    () => now, async ms => { now += ms; }, async (_path, stop) => { stops.push(stop); });
  assert.deepEqual(summary, {status: 'connection or query failed', recorded: 1, skipped: 0});
  const [stop] = stops;
  assert.equal(stop.reason, 'child-exit');
  assert.deepEqual(stop.connection?.exit, {code: 3, signal: null, monoMs: 1100});
  assert.deepEqual(stop.connection?.postgres, {reason: 'statement_timeout', sqlstate: '57014'});
  assert.match(stop.connection?.stderrTail ?? '', /statement timeout/);
  assert.deepEqual(stop.lastSample, {second: 0, monoMs: 100, writtenMonoMs: 100});
});

test('the PostgreSQL request timeout records when its timer ran and distinguishes the resulting kill', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const child = fakeChild();
  child.kill = () => {
    child.emit('exit', null, 'SIGKILL');
    child.emit('close', null, 'SIGKILL');
    return true;
  };
  let now = 200;
  const connection = diagnosticConnection([], diagnosticSql, pgDiagnostics, () => child, () => now);
  const result = connection.read(new AbortController().signal);
  now = 1_000;
  t.mock.timers.tick(pgDiagnostics.requestMs);
  assert.equal(await result, undefined);
  const stop = await connection.close();
  assert.deepEqual(stop.failure, {reason: 'request-timeout', monoMs: 1000, requestStartedMonoMs: 200, deadlineMonoMs: 950});
  assert.deepEqual(stop.exit, {code: null, signal: 'SIGKILL', monoMs: 1000});
});
