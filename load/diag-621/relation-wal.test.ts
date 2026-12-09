import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { maintenance, normalizeWal, parseRelationWal, relationWal, resolveRelations, verifyRelations, walStartCheckpoint } from './wal/relation-wal.ts';

const stats = `WAL statistics between 0/186B390 and 0/186B5F0:
Type                                           N      (%)          Record size      (%)             FPI size      (%)        Combined size      (%)
----                                           -      ---          -----------      ---             --------      ---        -------------      ---
Heap/INSERT                                    2 (  66.67)                  120 (  50.00)                    0 (   0.00)                  120 (   1.42)
Heap2/MULTI_INSERT                             1 (  33.33)                  120 (  50.00)                 8192 ( 100.00)                 8312 (  98.58)
                                        --------                       --------                     --------                         --------
Total                                          3                            240 [2.85%]                 8192 [97.15%]                   8432 [100%]
`;

test('PostgreSQL 18 record stats sum record and FPI bytes and recognize an empty filtered dump', () => {
  const { total, byRecord } = parseRelationWal(stats);
  assert.deepEqual(total, { records: 3, recordBytes: 240, fpiBytes: 8192, bytes: 8432 });
  assert.equal(byRecord['Heap2/MULTI_INSERT'].records, 1);
  assert.deepEqual(parseRelationWal('').total, { records: 0, recordBytes: 0, fpiBytes: 0, bytes: 0 });
  assert.throws(() => parseRelationWal(stats.split('\n').slice(0, 5).join('\n')), /incomplete/);
  assert.throws(() => parseRelationWal(stats.replace('8432 [100%]', '8433 [100%]')), /incomplete/);
});

const relations = [
  'public.channel_log', 'public.channels', 'public.users', 'public.message_search_terms', 'public.message_search_terms.toast',
  'public.message_search_terms_lookup', maintenance, 'public.messages', 'public.messages_pkey',
].map((name, i) => ({ name, oid: 100 + i, locator: `1663/200/${300 + i}` }));

test('resolve catalog filenodes and mark changes to locators or relation membership INVALID', () => {
  const sql = (query: string) => {
    assert.match(query, /pg_relation_filenode\(t\.oid\)/);
    assert.match(query, /SELECT confrelid FROM pg_constraint/);
    return JSON.stringify(relations);
  };
  const before = resolveRelations(sql, false);
  verifyRelations(before, relations.toReversed());
  assert.throws(() => resolveRelations(sql, true), /INVALID/);
  assert.throws(() => resolveRelations(() => JSON.stringify(relations.filter(row => row.name !== 'public.users')), false),
    /INVALID/);
  const after = before.map(row => row.name === maintenance ? { ...row, locator: '1663/200/999' } : row);
  assert.throws(() => verifyRelations(before, after), /INVALID.*relfilenode.*message_search_terms_maintenance/);
  assert.throws(() => verifyRelations(before, before.slice(1)), /INVALID/);
  assert.throws(() => verifyRelations(before, before.map(row => ({ ...row, oid: row.oid + 1 }))), /INVALID/);
});

test('normalize record and FPI bytes by committed Messages and verified term rows', () => {
  const total = { bytes: 800, records: 20, recordBytes: 300, fpiBytes: 500 };
  assert.deepEqual(normalizeWal(total, 4, 100), {
    ...total, perVerifiedCommit: { bytes: 200, records: 5, recordBytes: 75, fpiBytes: 125 },
    perTermRow: { bytes: 8, records: 0.2, recordBytes: 3, fpiBytes: 5 },
  });
  assert.throws(() => normalizeWal(total, 4, 0), /INVALID/);
});

test('checkpoint distance uses the sampled WAL start LSN', () => {
  const checkpoint = { redoLsn: '0/C0', bytesSinceRedo: 64, timeline: 1 };
  assert.deepEqual(walStartCheckpoint(query => {
    assert.match(query, /pg_wal_lsn_diff\('0\/100', redo_lsn\)/);
    return JSON.stringify(checkpoint);
  }, '0/100'), checkpoint);
  assert.throws(() => walStartCheckpoint(() => JSON.stringify({ ...checkpoint, bytesSinceRedo: -1 }), '0/100'), /INVALID/);
});

test('filtered and unfiltered stats use the same database binary and LSN bounds', t => {
  const prefix = ['exec', '-u', 'postgres', '-e', 'LC_ALL=C', 'db-id', '/bin/pg_waldump'];
  const unfiltered = [...prefix, '--stats=record', '--path', '/data/pg_wal', '--timeline', '1',
    '--start', '0/100', '--end', '0/200'];
  const calls = t.mock.method(childProcess, 'execFileSync', (program: string, args: string[]) => {
    assert.equal(program, 'docker');
    if (args.at(-1) === '--version') {
      assert.deepEqual(args, [...prefix, '--version']);
      return 'pg_waldump (PostgreSQL) 18.6';
    }
    assert.deepEqual(args.slice(0, unfiltered.length), unfiltered);
    if (args.length === unfiltered.length) return stats;
    assert.equal(args.at(-2), '--relation');
    return args.at(-1) === relations[0].locator ? '' : stats;
  });
  syncBuiltinESMExports();
  const db = { db: 'db-id', sql: (query: string) => { assert.equal(query, 'SHOW data_directory'); return '/data'; }, dc: () => '/bin' };
  const checkpoint = { redoLsn: '0/C0', bytesSinceRedo: 64, timeline: 1 };
  const result = relationWal(db, { start: '0/100', end: '0/200' }, checkpoint, relations, 3, 30);
  assert.equal(calls.mock.callCount(), relations.length + 2);
  assert.equal(result.pgWaldumpVersion, 'pg_waldump (PostgreSQL) 18.6');
  assert.deepEqual(result.checkpointAtStart, checkpoint);
  assert.equal(result.wholeWindow.recordBytes, 240);
  assert.equal(result.wholeWindow.fpiBytes, 8192);
  assert.equal(result.relations[0].records, 0);
  assert.equal(result.relations[1].perTermRow.records, 0.1);
  assert.deepEqual(result.attributionBounds.bytes, { attributed: { min: 8432, max: 8432 }, unattributed: { min: 0, max: 0 } });
});
