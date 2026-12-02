import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { org, uuid } from './seed.ts';
import { expectedTerms, insertSql, verifyTerms } from './d3r/backfill.ts';
import { readSource, sources } from './d3r/path.ts';

test('term backfill uses the reference insert covered by the server send equivalence test and independently verifies each Message', async () => {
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
  for (const corrupted of [false, true]) {
    let fetched = false;
    const result = await verifyTerms(async query => {
      assert.doesNotMatch(query, /fukulow_search_terms\(m.body\)/);
      if (!fetched && query.includes(org(1))) {
        fetched = true;
        return JSON.stringify([after, 'aa🦉a', 5, corrupted ? 'bad digest' : digest, true]);
      }
      return '';
    }, 1, 5);
    assert.equal(result.equal, !corrupted);
  }
});
