import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagnosticArgs, diagnosticSql, pgDiagnostics, sampleDiagnostics } from './pg-diagnostics.ts';

function setup(reply: (index: number) => string | undefined, skipTo?: number) {
  let requests = 0, closed = 0, now = 0;
  const rows: string[] = [];
  const end = new AbortController();
  const connect = () => ({
    read: async () => reply(requests++),
    close: () => { closed++; },
  });
  const create = async () => ({
    write: async (line: string) => { rows.push(line); return {bytesWritten: Buffer.byteLength(line)}; },
    close: async () => { closed++; },
  });
  return {rows, closed: () => closed, requests: () => requests,
    run: () => sampleDiagnostics('client', 'unused', 4, 0, end.signal, connect, create,
      () => now, async ms => { now = Math.max(now + ms, skipTo ?? 0); })};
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
  }
});

test('PostgreSQL diagnostic artifact failure never opens a connection or escapes into the window', async () => {
  const signal = new AbortController().signal;
  let opened = false;
  const result = await sampleDiagnostics('client', 'unused', 1, 0, signal, () => {
    opened = true;
    throw new Error('unexpected');
  }, async () => { throw new Error('private artifact error'); });
  assert.deepEqual(result, {status: 'artifact I/O failed', recorded: 0, skipped: 0});
  assert.equal(opened, false);
});
