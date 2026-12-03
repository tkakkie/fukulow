import assert from 'node:assert/strict';
import test from 'node:test';
import { queries } from './queries.ts';
import { accepts, shortIds } from './d3r/acceptance.ts';
import { prepare } from './d3r/engine.ts';
import { benchmarkScript, drivingCandidates, pgbenchFormat, productionPath, readSource, sources, tokens } from './d3r/path.ts';

test('production d3r steps and SQL bind order have an independent source guard', () => {
  const path = productionPath();
  assert.equal(path.hashes[sources.engine], '13e1bf497cd086e006893aeec06c8bf6ea89d64795106d748aec8a2de1210ff6');
  assert.equal(path.page + ';', readSource(sources.page).trim());
  assert.match(prepare(path.page), /uuid, uuid\[\], text\[\], text\[\], text, uuid, bigint/);
  const script = benchmarkScript(path.page, '開発 API', true);
  const ordered = ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'fukulow.organization_id',
    "SET LOCAL statement_timeout = '2s'", 'membership_revision = 0', 'cm.membership_revision = u.membership_revision',
    'u.id IN(c.lower_member_id,c.higher_member_id)', 'SET LOCAL plan_cache_mode = force_generic_plan',
    'fukulow_search_normalize(:raw_query)', 'ORDER BY char_length(token) DESC, position DESC',
    'left(token, 3)', 'LIMIT 8) AS driving_candidates', '\\if :run_page',
    'FROM unnest(:driving_candidates::text[])', 'FROM unnest(:scopes::uuid[])', 'LIMIT :size::bigint + 1', 'COMMIT'];
  let after = -1;
  for (const part of ordered) {
    const index = script.indexOf(part, after + 1);
    assert.ok(index > after, part);
    after = index;
  }
});

test('Rust scalar and whitespace semantics preserve all five frozen rejections', () => {
  assert.deepEqual(queries.filter(([id]) => shortIds.includes(id)).map(([, raw]) => raw), ['開', '麒', 'a', 'ø', '🦉']);
  for (const [id, raw] of queries.filter(([id]) => shortIds.includes(id))) {
    assert.deepEqual(drivingCandidates(tokens(raw)), []);
    const script = benchmarkScript(productionPath().page, raw, true);
    assert.match(script, /char_length\(token\) >= 2/);
    assert.match(script, /THEN 'search_query_too_short'/);
    assert.match(script, /COMMIT;\n\\shell echo d3r-outcome :outcome$/);
    assert.doesNotMatch(script, /1 \/|guard/);
    assert.doesNotMatch(benchmarkScript(productionPath().page, raw), /\\shell/, id);
  }
  assert.deepEqual(tokens(' \u0085開発\u3000 API\u00a0'), ['開発', 'API']);
  assert.deepEqual(tokens('\ufeff開発'), ['\ufeff開発']);
  assert.equal(drivingCandidates(['abcd', '🦉🦉𐐀x'])[0], '🦉🦉𐐀');
  assert.deepEqual(drivingCandidates(['x', '開発']), ['開発']);
  assert.equal(queries.filter(([id]) => accepts(id)).length, 23);
});

test('harness driving candidates match the Rust rank fixtures', () => {
  assert.deepEqual(drivingCandidates(['abcdefghijklmnop', 'uvw1xy', '開発', '犬', '開発']),
    ['abc', 'nop', '1xy', '開発', 'w1x', 'vw1', 'uvw', 'ijk']);
  assert.deepEqual(drivingCandidates(['開発', '🦉𐐀京x', 'abce']),
    ['abc', '𐐀京x', 'bce', '開発', '🦉𐐀京']);
  assert.deepEqual(drivingCandidates(['犬', '界界界界', '界界']), ['界界界', '界界']);
});

test('pgbench script keeps no variable-like colon inside string literals', () => {
  const page = productionPath().page;
  const bound = pgbenchFormat(page);
  assert.ok(page.includes(`'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`));
  assert.ok(bound.includes(`('YYYY-MM-DD"T"HH24' || chr(58) || 'MI' || chr(58) || 'SS.US"Z"')`));
  for (const literal of benchmarkScript(page, '開発 API', true).match(/'(?:[^']|'')*'/g) ?? [])
    assert.doesNotMatch(literal, /:[A-Za-z_]/, literal);
  assert.throws(() => pgbenchFormat(page.replace(`'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`, `'HH24:MI'`)), /format changed/);
});
