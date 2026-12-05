import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Fixture } from './fixture.ts';
import { assertStageSTarget, churnRanges, stageSClone } from './stage-s-clone.ts';
import { tails } from './stage-s-plan.ts';

const fixture = {database: 'w1_fixture', container: 'pg', organization: '00000000-0000-4000-8000-000000000001'} as Fixture;

test('Stage S rejects VACUUM and append targets on the fixture even if it looks like a clone', () => {
  assert.throws(() => assertStageSTarget(fixture, fixture), /never the W1 fixture/);
  const lookalike = {...fixture, database: 'd3r_diag_s_0000000000000001'};
  assert.throws(() => assertStageSTarget(lookalike, lookalike), /never the W1 fixture/);
  assert.throws(() => assertStageSTarget(fixture, {...lookalike, container: 'other'}), /requires its own clone/);
  assert.doesNotThrow(() => assertStageSTarget(fixture, lookalike));
});

test('FILE_COPY detects the disabled fixture reloption and mutations require the same clone setting', () => {
  const history: {target: string; sql: string}[] = [];
  const events: unknown[] = [];
  const run = (target: Fixture, sql: string, database = target.database) => {
    history.push({target: database, sql});
    if (sql.includes('pg_class')) return database === fixture.database ? '["autovacuum_enabled=false"]' : 'null';
    return '';
  };
  const clone = stageSClone(fixture, event => events.push(event), run);
  assert.deepEqual(events[0], {kind: 'fixture-reloptions', options: ['autovacuum_enabled=false']});
  assert.match(history[1].sql, /TEMPLATE "w1_fixture" STRATEGY FILE_COPY/);
  assert.equal(history[1].target, 'postgres');
  assert.throws(() => clone.vacuum(), /Expected autovacuum_enabled=false/);
  assert.throws(() => clone.append(0, 3000), /Expected autovacuum_enabled=false/);
  assert.equal(history.filter(entry => entry.target === fixture.database).length, 1);
  assert.equal(history.some(entry => /VACUUM|generate_series/.test(entry.sql)), false);
  clone.drop();
  assert.equal(history.at(-1)?.sql, `DROP DATABASE "${clone.target.database}";`);
});

test('churn ranges extend the full fixture without gaps or extra levels', () => {
  let end = 180_000;
  for (const [index, tail] of tails.entries()) {
    const ranges = churnRanges(tails[Math.max(0, index - 1)], tail);
    for (const {lo, hi} of ranges) {
      assert.equal(lo, end + 1);
      assert.ok(hi - lo + 1 <= 18_000);
      end = hi;
    }
    assert.equal(end, 180_000 + tail);
  }
});
