import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { org, uuid } from './seed.ts';
import { backfill, expectedTerms, insertSql, verifyTerms } from './d3r/backfill.ts';
import { readSource, sources } from './d3r/path.ts';

test('term backfill uses the reference insert covered by the server send equivalence test and independently verifies each Message', () => {
  const after = uuid(42);
  const engine = readSource(sources.engine);
  const sql = insertSql(engine, 2, after);
  assert.match(sql, /public\.fukulow_search_terms\(m.body\)/);
  assert.match(sql, /m.id=ANY\(ARRAY\(SELECT id FROM batch\)\) AND NOT m.deleted/);
  assert.ok(sql.includes(org(2)) && sql.includes(after));
  assert.throws(() => insertSql(engine.replace('fn insert_terms(', 'fn renamed_insert_terms('), 2, after),
    /Reference term insertion in insert_terms changed/);
  assert.throws(() => insertSql(engine.replace(' AND NOT m.deleted', ''), 2, after),
    /Reference term insertion in insert_terms changed/);
  const knownTerms = ['aa', 'aa🦉', 'a🦉', 'a🦉a', '🦉a'];
  const digest = createHash('sha256').update(knownTerms.map(t => [...t].length + t).join('')).digest('hex');
  assert.deepEqual(expectedTerms('aa🦉a'), {count: 5, sha256: digest});
  assert.equal(expectedTerms('aaaa').count, 2);
  assert.equal(expectedTerms('🦉').count, 0);
});

const fetch = 'FETCH FORWARD 5000 FROM term_verification;';

test('term verification uses one full-key aggregate and pages the cursor in a read-only transaction', async () => {
  const term = expectedTerms('aa🦉a');
  const good = ['aa🦉a', term.count, term.sha256];
  const zero = ['', 0, null];
  for (const sample of [
    {name: 'valid', rows: [good, zero], total: 5, mismatches: 0, equal: true},
    {name: 'missing', rows: [['aa🦉a', 4, 'digest'], zero], total: 4, mismatches: 1, equal: false},
    {name: 'duplicate or replacement with the same count', rows: [['aa🦉a', 5, 'digest'], zero], total: 5, mismatches: 1, equal: false},
    {name: 'missing under the correct key', rows: [['aa🦉a', 0, null], zero], total: 5, mismatches: 1, equal: false},
    {name: 'extra under a wrong key', rows: [good, zero], total: 6, mismatches: 0, equal: false},
    {name: 'extra on a deleted Message', rows: [good, ['', 1, 'digest']], total: 6, mismatches: 1, equal: false},
    {name: 'missing Message', rows: [good], total: 5, mismatches: 0, equal: false},
  ]) {
    const calls: string[] = [];
    const pages = sample.rows.map(row => JSON.stringify(row));
    const result = await verifyTerms(async (query, timeoutMs) => {
      calls.push(query);
      if (query === fetch) {
        assert.equal(timeoutMs, 3_600_000);
        return pages.shift() ?? '';
      }
      return '';
    }, 2, sample.total);
    assert.deepEqual(result, {checked: sample.rows.length, expectedTermRows: 5,
      mismatches: sample.mismatches, equal: sample.equal}, sample.name);
    assert.match(calls[0], /^BEGIN READ ONLY;.*DECLARE term_verification NO SCROLL CURSOR FOR/s);
    assert.match(calls[0], /WITH actual AS MATERIALIZED \(/);
    assert.match(calls[0], /ON \(a.organization_id, a.channel_id, a.created_at, a.message_id\) = \(m.organization_id, m.channel_id, m.created_at, m.id\)/);
    assert.equal(calls[0].match(/public\.message_search_terms/g)?.length, 1);
    assert.doesNotMatch(calls[0], /fukulow_search_terms\(|\b(?:CREATE|DROP)\b/i);
    assert.deepEqual(calls.slice(1), [...Array(sample.rows.length + 1).fill(fetch), 'ROLLBACK;']);
  }
});

test('term verification rolls back after a failed fetch', async () => {
  const calls: string[] = [];
  const failure = new Error('failed fetch');
  await assert.rejects(verifyTerms(async query => {
    calls.push(query);
    if (query === fetch) throw failure;
    return '';
  }, 0, 0), failure);
  assert.deepEqual(calls.slice(1), [fetch, 'ROLLBACK;']);
});

test('backfill records WAL, heap and index stats before opening the verification cursor', async () => {
  const responses = ['0/1', '12', JSON.stringify({termRows: 0, tableBytes: 8192, indexes: {message_search_terms_lookup: 8192}})];
  const commands: string[] = [];
  const record = await backfill(async query => {
    commands.push(query);
    return responses.shift() ?? '';
  }, async () => '[null,0]', readSource(sources.engine), 0);
  assert.match(commands[0], /pg_current_wal_insert_lsn/);
  assert.match(commands[1], /pg_wal_lsn_diff/);
  assert.match(commands[2], /pg_table_size.*pg_relation_size/s);
  assert.match(commands[3], /^BEGIN READ ONLY;/);
  assert.deepEqual(commands.slice(4), [fetch, 'ROLLBACK;']);
  assert.equal(record.walBytes, 12);
  assert.equal(record.tableBytes, 8192);
  assert.deepEqual(record.indexes, {message_search_terms_lookup: 8192});
  assert.ok(record.verification.equal);
});
