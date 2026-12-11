import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Snapshot } from '../slice5/stack.ts';
import { collectDiagnosticArm, runDiagnosticArms } from './diagnostic-arms.ts';
import { targets } from './plan.ts';
import { configureRestoredDatabase, withDiagnosticWal } from './wal-retention.ts';
import { scale } from './workload.ts';

test('the measured restore leaves PostgreSQL settings alone', async () => {
  assert.match(await readFile(new URL('./stack.ts', import.meta.url), 'utf8'), /'-c', 'max_wal_size=1GB'/);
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
  const enoughKiB = String(8 * 1024 ** 2);
  const lowSpace = 'Diagnostic WAL requires 8 GiB free (8589934592 bytes) on the database WAL filesystem. 1024 bytes available.';
  const failedRead = /Cannot read free bytes.*Safety margin is 8 GiB free \(8589934592 bytes\)[\s\S]*df: permission denied/;
  await writeFile(diskKiB, enoughKiB);
  await writeFile(walBytes, '1');
  await writeFile(join(dir, 'docker'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('df -Pk "$PGDATA/pg_wal"')) {
  const available = fs.readFileSync(${JSON.stringify(diskKiB)}, 'utf8');
  if (available === 'fail') {
    console.error('df: permission denied');
    process.exit(1);
  }
  console.log('Filesystem 1024-blocks Used Available Capacity Mounted on\\ndisk 10000000 1 ' + available + ' 1% /db');
} else if (args.includes("SELECT lsn FROM pg_create_physical_replication_slot('ed287_diagnostic', true, true)")) {
  if (!args.includes('-i') || args.slice(-2).join(' ') !== '-f -') process.exit(2);
  fs.appendFileSync(${JSON.stringify(events)}, 'reserved\\n');
  process.stdin.resume();
  process.stdin.on('end', () => fs.appendFileSync(${JSON.stringify(events)}, 'dropped\\n'));
  console.log('0/1000000');
} else if (args.some(arg => arg.includes('pg_replication_slots'))) {
  console.log(fs.readFileSync(${JSON.stringify(walBytes)}, 'utf8') + '|reserved');
} else if (args.some(arg => arg.includes('pg_get_wal_block_info'))) {
  fs.appendFileSync(${JSON.stringify(events)}, 'inspected\\n');
  console.log('{"count":3,"bytes":8192}');
} else if (args[0] === 'logs') {
  // No transactions were run.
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
    const result = withDiagnosticWal('fixture', stop.signal, async (armSignal, beforeInspection) => {
      assert.equal(await readFile(events, 'utf8'), 'reserved\n');
      await beforeInspection();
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
  await t.test('unreadable df output prevents reservation', async () => {
    await writeFile(events, '');
    await writeFile(diskKiB, 'unreadable');
    await assert.rejects(withDiagnosticWal('fixture', new AbortController().signal, async () => assert.fail()), /Unreadable df output/);
    assert.equal(await readFile(events, 'utf8'), '');
  });

  await writeFile(walBytes, '1');
  for (const [scenario, available, error] of [
    ['free disk drops below the margin', '1', {message: lowSpace}],
    ['df fails', 'fail', failedRead],
  ] as const) {
    await t.test(`the monitor closes the slot during an arm when ${scenario}`, async () => {
      await writeFile(events, '');
      await writeFile(diskKiB, enoughKiB);
      const signal = new AbortController().signal;
      await assert.rejects(withDiagnosticWal('fixture', signal, async armSignal => {
        await writeFile(diskKiB, available);
        const deadline = AbortSignal.timeout(8000);
        // Keep the workload pending until the slot drops to exercise cancellation before cleanup.
        while (await readFile(events, 'utf8') !== 'reserved\ndropped\n')
          await delay(20, undefined, {signal: deadline});
        assert.ok(armSignal.aborted);
        armSignal.throwIfAborted();
      }), error);
      assert.equal(signal.aborted, false);
    });
  }

  await t.test('disk failures at the inspection boundary are report-only and later arms inspect WAL', async () => {
    await writeFile(events, '');
    const reports: object[] = [];
    const signal = new AbortController().signal;
    const profile = {...scale(true), diagnosticWrites: 0};
    const fixture = {organization: 'org', channels: [], heads: [], members: [], tokens: [],
      targets: () => ({typical: targets([]), maximum: targets([]), expansion: targets([])})};
    const snapshot: Snapshot = {lsn: '0/1000000', wal: {records: 0, fpi: 0, bytes: 0}, relationBytes: 0,
      allAutovacuum: 0, checkpoints: 0, buffersWritten: 0, statsReset: '', walReset: '', relations: [], workers: 0};
    let ended = 0;
    await runDiagnosticArms(1, signal, report => reports.push(report), async (block, size, operation) => {
      await writeFile(diskKiB, enoughKiB);
      let snapshots = 0;
      const sql = (statement: string) => {
        if (statement.includes('json_agg(oid::bigint')) return '[]';
        if (statement.startsWith('SELECT pg_wal_lsn_diff')) return '1';
        assert.match(statement, /pg_current_wal_lsn\(\)/);
        if (++snapshots === 1) return JSON.stringify(snapshot);
        if (block === 'G1') writeFileSync(diskKiB, operation === 'edit' ? '1' : 'fail');
        return JSON.stringify({...snapshot, lsn: '0/1000001'});
      };
      const stack = {db: 'fixture', sql, env: {}, compose: [], dc: () => '', down: () => '', app: '', base: '', network: ''};
      return collectDiagnosticArm({stack, fixture, generation: 'fixture', signal}, profile, size, operation);
    }, async () => { ended++; });
    assert.equal(ended, 4);
    assert.partialDeepStrictEqual(reports, [
      {block: 'G1', operation: 'edit', complete: false, fullPageImages: null, fullPageImagesReason: lowSpace},
      {block: 'G1', operation: 'delete', complete: false, fullPageImages: null},
      {block: 'G2', operation: 'edit', complete: true, fullPageImages: {count: 3, bytes: 8192}},
      {block: 'G2', operation: 'delete', complete: true, fullPageImages: {count: 3, bytes: 8192}},
    ]);
    assert.ok('fullPageImagesReason' in reports[1]);
    assert.match(String(reports[1].fullPageImagesReason), failedRead);
    assert.equal(await readFile(events, 'utf8'), 'reserved\ndropped\n'.repeat(2) + 'reserved\ninspected\ndropped\n'.repeat(2));
  });
});
