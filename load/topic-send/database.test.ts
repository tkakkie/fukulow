import assert from 'node:assert/strict';
import test from 'node:test';
import { maintenanceRelations } from '../diag-621/c3-fixture.ts';
import { databaseDelta, type DbSnapshot } from './database.ts';

function snapshot(): DbSnapshot {
  return {
    at: 100_000, control: { lsn: '0/100000', redo: '0/1000', checkpoint: '0/1100', time: 'then' },
    dealloc: 0, statsReset: 'then',
    statements: [{ toplevel: true, queryid: '1', calls: 1, query: 'INSERT INTO messages', total_exec_time: 2,
      wal_records: 0, wal_bytes: '0', wal_fpi: 0, shared_blks_hit: 0, shared_blks_read: 0, shared_blks_dirtied: 0 }],
    maintenance: maintenanceRelations.map((name, i) => ({ name, main: true, oid: i, disabled: true, vacuum: 0, analyze: 0,
      lastVacuum: null, lastAnalyze: null })),
    tables: maintenanceRelations.map(name => ({ name, inserts: 0, updates: 0, hot: 0, indexBytes: 1000 })),
  };
}

function run(options: { change?: (a: DbSnapshot) => void; wal?: string; line?: string } = {}) {
  const before = snapshot(), after = snapshot();
  after.at = 160_000;
  after.control.lsn = '0/200000';
  after.statements[0].calls += 2;
  after.statements[0].total_exec_time += 8;
  after.statements[0].shared_blks_hit += 3;
  after.tables[0].inserts++;
  options.change?.(after);
  return databaseDelta(before, after, query => query.includes('pg_current_wal_flush_lsn') ? 't'
    : query.includes('pg_get_wal_records_info') ? options.wal ?? '[]' : '1048576',
  options.line ?? 'ready', 100_000, 160_000, 'topic_send_1');
}

test('database evidence computes isolated window deltas from cumulative counters', () => {
  const delta = run();
  assert.deepEqual(delta.reasons, []);
  assert.equal(delta.bytes, 1048576);
  assert.equal(delta.tables[0].inserts, 1);
  assert.deepEqual(delta.statements[0], { query: 'INSERT INTO messages', queryid: '1', toplevel: true,
    calls: 2, meanExecMs: 4, totalExecMs: 8, shared_blks_hit: 3, shared_blks_read: 0, shared_blks_dirtied: 0 });
});

test('checkpoint start or completion invalidates a cell, as does statement eviction', () => {
  for (const type of ['CHECKPOINT_REDO', 'CHECKPOINT_ONLINE'])
    assert.match(run({ wal: JSON.stringify([{ lsn: '0/101000', type }]) }).reasons.join(), /checkpoint/);
  assert.match(run({ change: a => { a.dealloc++; } }).reasons.join(), /eviction/);
});

test('controlled-table vacuum or analyze is invalid by logs or counters', () => {
  for (const kind of ['vacuum', 'analyze'] as const) {
    assert.match(run({ change: a => { a.maintenance[0][kind]++; } }).reasons.join(), /automatic maintenance/);
    assert.match(run({ line: `1970-01-01 00:02:00.000 UTC [abc] user db | LOG:  automatic ${kind} of table "topic_send_1.public.messages"` })
      .reasons.join(), /automatic maintenance/);
  }
  assert.throws(() => run({ change: a => { a.maintenance[0].disabled = false; } }), /maintenance coverage/);
});
