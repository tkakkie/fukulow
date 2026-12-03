import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { jsonName, label, log, markdown, markdownName, report, writeReport, type Run } from './report.ts';
import type { Sample } from './sampling.ts';

const header = {mode: 'smoke', rows: 1000, startedAt: 't', editTermsBlobSha: 'test-blob-sha'} as const;

test('both report files label a partial run and explain unavailable derivations', () => {
  const out = mkdtempSync(join(tmpdir(), 'diagnostic-wal-report-'));
  try {
    writeReport(out, {...header, errors: ['phase stopped'], phases: []});
    assert.deepEqual(readdirSync(out).sort(), [jsonName, markdownName].sort());
    const json = JSON.parse(readFileSync(join(out, jsonName), 'utf8'));
    assert.equal(json.label, label);
    assert.equal(json.evidence, false);
    assert.equal(json.editTermsBlobSha, header.editTermsBlobSha);
    const md = readFileSync(join(out, markdownName), 'utf8');
    assert.ok(md.startsWith(`# ${label}\n`));
    assert.match(md, /First-touch FPI share.*NOT EVALUATED/);
    assert.match(md, /phase stopped/);
    assert.match(md, /backfill state before W1 Sends/);
    assert.match(md, /product term diff SQL \(`server\/src\/messages\/search\/edit_terms\.sql`\)/);
    assert.match(md, /Deletes still count deleted terms via psql ROW_COUNT/);
  } finally {
    rmSync(out, {recursive: true});
  }
});

test('the report gives deleted, inserted and unchanged term rows per operation', () => {
  const table = {n_tup_ins: 0, n_tup_upd: 0, n_tup_del: 0, n_tup_hot_upd: 0, n_dead_tup: 0,
    autovacuum_count: 0, last_autovacuum: null, total_autovacuum_time: 0};
  const before: Sample = {boundary: 'before', elapsedMs: 0, walLsnBytes: 0, at: 't', lsn: '0/0', blockSize: 8192,
    dbStatsReset: null, io: null, vacuum: [],
    wal: {wal_bytes: 0, wal_fpi: 0, wal_records: 0, wal_buffers_full: 0, stats_reset: 't'},
    checkpointer: {num_timed: 0, num_requested: 0, num_done: 0, buffers_written: 0, stats_reset: 't'},
    checkpointerWait: 'CheckpointerMain', redoLsn: '0/0', tables: {messages: table, message_search_terms: table}};
  const phase: Run['phases'][number] = {id: 'E1', planned: 1, plannedEdits: 1, planMs: 20, completed: true,
    targets: [], samples: [before, {...before, boundary: 'after', elapsedMs: 20}],
    operations: [{index: 0, kind: 'Edit', startedMs: 0, completedMs: 1, latencyMs: 1, lagMs: 0,
      termRowsDeleted: 2, termRowsInserted: 3, termRowsUnchanged: 7}]};
  const result = report({...header, errors: [], phases: [phase]});
  assert.equal(result.phases[0].metrics?.termRowsUnchangedPerOp, 7);
  const md = markdown(result);
  assert.match(md, /Terms deleted \/ inserted \/ unchanged per op/);
  const row = md.split('\n').find(line => line.startsWith('| E1 |'));
  assert.equal(row?.split('|')[7].trim(), '2 / 3 / 7');
});

test('runtime log and error lines each carry the diagnostic label', t => {
  const stdout = t.mock.method(console, 'log', () => {});
  const stderr = t.mock.method(console, 'error', () => {});
  log('one\ntwo');
  log('three\nfour', true);
  for (const method of [stdout, stderr]) {
    assert.equal(method.mock.callCount(), 2);
    assert.ok(method.mock.calls.every(call => String(call.arguments[0]).startsWith(label + ' | ')));
  }
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('./run.ts', import.meta.url))], {encoding: 'utf8'});
  assert.equal(cli.status, 1);
  assert.ok(cli.stderr.trim().split('\n').every(line => line.startsWith(label + ' | ')));
});
