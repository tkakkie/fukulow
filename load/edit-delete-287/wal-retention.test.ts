import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { configureRestoredDatabase, withDiagnosticWal } from './wal-retention.ts';

test('the measured restore leaves PostgreSQL settings alone', async () => {
  const calls: string[] = [];
  const sql = (statement: string) => {
    calls.push(statement);
    return statement === 'SHOW max_slot_wal_keep_size;' ? '4GB' : '';
  };
  const signal = new AbortController().signal;
  await configureRestoredDatabase(sql, false, signal);
  assert.equal(calls.length, 0);
  await configureRestoredDatabase(sql, true, signal);
  assert.deepEqual(calls.map(call => call.replace(/\s+/g, ' ')), [
    "ALTER SYSTEM SET max_slot_wal_keep_size = '4GB';", 'SELECT pg_reload_conf();', 'SHOW max_slot_wal_keep_size;',
    'CREATE EXTENSION pg_walinspect; ALTER ROLE fukulow_app SET log_min_duration_statement = 0;',
  ]);
  calls.length = 0;
  await configureRestoredDatabase(sql, false, signal);
  assert.equal(calls.length, 0);
});

test('the slot session closes on success, failure, abort and WAL budget exhaustion', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ed287-wal-'));
  t.after(() => rm(dir, {recursive: true}));
  const path = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${path ?? ''}`;
  t.after(() => { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; });
  const events = join(dir, 'events');
  const walBytes = join(dir, 'bytes');
  const diskKiB = join(dir, 'disk-kib');
  await writeFile(diskKiB, String(9 * 1024 ** 2));
  await writeFile(walBytes, '1');
  await writeFile(join(dir, 'docker'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('df -Pk "$PGDATA/pg_wal"')) {
  const available = fs.readFileSync(${JSON.stringify(diskKiB)}, 'utf8');
  console.log('Filesystem 1024-blocks Used Available Capacity Mounted on\\ndisk 10000000 1 ' + available + ' 1% /db');
} else if (args.includes("SELECT lsn FROM pg_create_physical_replication_slot('ed287_diagnostic', true, true)")) {
  if (!args.includes('-i') || args.slice(-2).join(' ') !== '-f -') process.exit(2);
  fs.appendFileSync(${JSON.stringify(events)}, 'reserved\\n');
  process.stdin.resume();
  process.stdin.on('end', () => fs.appendFileSync(${JSON.stringify(events)}, 'dropped\\n'));
  console.log('0/1000000');
} else if (args.some(arg => arg.includes('pg_replication_slots'))) {
  console.log(fs.readFileSync(${JSON.stringify(walBytes)}, 'utf8') + '|reserved');
} else process.exit(2);
`, {mode: 0o700});

  const cases = [
    {name: 'success', work: async () => 'inspected'},
    {name: 'failure', work: async () => { throw new Error('workload failed'); }, error: /workload failed/},
    {name: 'abort', work: async (stop: AbortController) => {
      stop.abort(new Error('interrupted'));
      stop.signal.throwIfAborted();
    }, error: /interrupted/},
    {name: 'over budget', work: async (_stop: AbortController, arm: AbortSignal) => {
      await writeFile(walBytes, String(4 * 1024 ** 3 + 1));
      await delay(4000, undefined, {signal: arm});
    }, error: /exceeded its 4 GiB WAL budget/},
  ];
  for (const {name, work, error} of cases) await t.test(name, async () => {
    await writeFile(events, '');
    const stop = new AbortController();
    const result = withDiagnosticWal('fixture', stop.signal, async (armSignal, check) => {
      assert.equal(await readFile(events, 'utf8'), 'reserved\n');
      await check();
      return work(stop, armSignal);
    });
    if (error) await assert.rejects(result, error);
    else assert.equal(await result, 'inspected');
    assert.equal(await readFile(events, 'utf8'), 'reserved\ndropped\n');
  });
  await t.test('insufficient free space prevents reservation', async () => {
    await writeFile(events, '');
    await writeFile(diskKiB, '1');
    await assert.rejects(withDiagnosticWal('fixture', new AbortController().signal, async () => assert.fail()), /requires 8 GiB free/);
    assert.equal(await readFile(events, 'utf8'), '');
  });
});
