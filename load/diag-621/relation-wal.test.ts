import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { maintenance, normalizeWal, parseRelationWal, relationWal, resolveRelations, verifyRelations } from './wal/relation-wal.ts';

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
  'public.channel_log', 'public.message_search_terms', 'public.message_search_terms.toast',
  'public.message_search_terms_lookup', maintenance, 'public.messages', 'public.messages_pkey',
].map((name, i) => ({ name, oid: 100 + i, locator: `1663/200/${300 + i}` }));

test('resolve catalog filenodes and mark changes to locators or relation membership INVALID', () => {
  const sql = (query: string) => {
    assert.match(query, /pg_relation_filenode\(t\.oid\)/);
    return JSON.stringify(relations);
  };
  const before = resolveRelations(sql, false);
  verifyRelations(before, relations.toReversed());
  assert.throws(() => resolveRelations(sql, true), /INVALID/);
  const after = before.map(row => row.name === maintenance ? { ...row, locator: '1663/200/999' } : row);
  assert.throws(() => verifyRelations(before, after), /INVALID.*relfilenode.*message_search_terms_maintenance/);
  assert.throws(() => verifyRelations(before, before.slice(1)), /INVALID/);
  assert.throws(() => verifyRelations(before, before.map(row => ({ ...row, oid: row.oid + 1 }))), /INVALID/);
});

test('normalize counts by committed Messages and verified total term rows separately', () => {
  assert.deepEqual(normalizeWal({ bytes: 800, records: 20 }, 4, 100), {
    bytes: 800, records: 20, perVerifiedCommit: { bytes: 200, records: 5 }, perTermRow: { bytes: 8, records: 0.2 },
  });
  assert.throws(() => normalizeWal({ bytes: 800, records: 20 }, 4, 0), /INVALID/);
});

test('each filtered dump uses the database container binary and the same exclusive end LSN', t => {
  const calls = t.mock.method(childProcess, 'execFileSync', (program: string, args: string[]) => {
    assert.equal(program, 'docker');
    assert.deepEqual(args.slice(0, -1), ['exec', '-u', 'postgres', '-e', 'LC_ALL=C', 'db-id',
      '/bin/pg_waldump', '--stats=record', '--path', '/data/pg_wal', '--timeline', '1',
      '--start', '0/100', '--end', '0/200', '--relation']);
    return args.at(-1) === relations[0].locator ? '' : stats;
  });
  syncBuiltinESMExports();
  const db = { db: 'db-id', sql: (query: string) => query === 'SHOW data_directory' ? '/data' : '1', dc: () => '/bin' };
  const result = relationWal(db, { start: '0/100', end: '0/200' }, relations, 3, 30);
  assert.equal(calls.mock.callCount(), relations.length);
  assert.equal(result.relations[0].records, 0);
  assert.equal(result.relations[1].perTermRow.records, 0.1);
});
