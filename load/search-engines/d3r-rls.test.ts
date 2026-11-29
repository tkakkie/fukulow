import assert from 'node:assert/strict';
import test from 'node:test';
import { evidence, rlsRecord } from './d3r.test.fixtures.ts';
import { org } from './seed.ts';
import { judge } from './d3r/acceptance.ts';
import { directRls, directRlsExpected, searchTables } from './d3r/rls.ts';

test('all five search tables must have enabled, forced and active RLS', () => {
  assert.equal(Object.keys(rlsRecord().tables).length, 5);
  for (const table of searchTables) assert.throws(() => rlsRecord(table), /RLS settings differ/);
});

test('direct RLS probes keep both search tables and both positive controls on one connection', () => {
  const calls: string[] = [];
  const record = directRls(sql => { calls.push(sql); return directRlsExpected; });
  assert.equal(calls.length, 1);
  assert.equal(record, directRlsExpected);
  const statements = calls[0].split(';').map(s => s.trim()).filter(Boolean);
  const probes = statements.filter(s => s.startsWith('SELECT EXISTS'));
  assert.equal(probes.length, 7);
  for (const sql of probes) assert.match(sql, /public\.messages .*public\.message_search_terms/s);
  assert.ok(probes[0].includes(org(1)));
  assert.ok(probes[1].includes(org(2)) && probes[3].includes(org(2)));
  const postCommit = statements.filter((sql, i) => sql.startsWith('SELECT EXISTS') && statements[i - 1] === 'COMMIT');
  assert.deepEqual(postCommit, [probes[2], probes[4], probes[6]]);

  for (const target of ['measured', 'restored']) {
    const missing = evidence();
    const failed = evidence();
    if (target === 'measured') {
      Reflect.deleteProperty(missing.denials, 'measuredRls');
      failed.denials.measuredRls = directRlsExpected.replace('f|f', 't|f');
    } else {
      Reflect.deleteProperty(missing.restore, 'rls');
      failed.restore.rls.cleanup = directRlsExpected.replace('f|f', 'f|t');
    }
    assert.equal(judge(missing), 'NOT EVALUATED');
    assert.equal(judge(failed), 'FAIL');
  }
});
