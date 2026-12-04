import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { accepts } from './d3r/acceptance.ts';
import { benchmarkCandidateStep, drivingCandidates, normalization, readSource, tokens } from './d3r/path.ts';
import { queries } from './queries.ts';
import { literal, org } from './seed.ts';

// These fixtures enter at the same stage as the Rust rank test, after normalization.
const rankFixtures = [
  ['abcdefghijklmnop uvw1xy 開発 犬 開発', ['abc', 'nop', '1xy', '開発', 'w1x', 'vw1', 'uvw', 'ijk']],
  ['開発 🦉𐐀京x abce', ['abc', '𐐀京x', 'bce', '開発', '🦉𐐀京']],
  ['犬 界界界界 界界', ['界界界', '界界']],
  ['犬 界界界界', ['界界界']],
] as const;

test('harness driving candidates match the Rust rank fixtures', () => {
  for (const [query, expected] of rankFixtures) {
    assert.deepEqual(drivingCandidates(tokens(query)), expected, query);
  }
});

test('pgbench driving candidates match the harness ranking in PostgreSQL', () => {
  const container = process.env.SEARCH_ORACLE_POSTGRES;
  assert.ok(container, 'Set SEARCH_ORACLE_POSTGRES to the PostgreSQL test container');
  const accepted = queries.filter(([id]) => accepts(id));
  assert.equal(accepted.length, 23);
  const cases = [
    ...rankFixtures.map(([query], index) => ({ id: `rank fixture ${index + 1}`, input: `SELECT ${literal(query)}::text` })),
    ...accepted.map(([id, raw]) => ({ id, input: normalization(raw) })),
  ];
  const statements = cases.map(({id, input}) =>
    `SELECT json_build_object('id', ${literal(id)}, 'normalized', (${input}),
      'runPage', run_page, 'candidates', driving_candidates)
    FROM (${benchmarkCandidateStep(input)}) ranked;`);
  const [normalizer] = readSource('server/migrations/202611210725_message_search.sql').split('\n\n', 1);
  const rows = execFileSync('docker', ['exec', '-i', container, 'psql', '-XqAt', '-U', 'postgres', '-d', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-v', 'current_member=1', '-v', `scopes=ARRAY['${org(1)}']`], {
    input: ['BEGIN;', normalizer, ...statements, 'ROLLBACK;'].join('\n'),
    encoding: 'utf8',
    timeout: 30_000,
  }).trim().split('\n');
  assert.equal(rows.length, cases.length);
  for (const [index, row] of rows.entries()) {
    const { id, normalized, runPage, candidates }: {
      id: string; normalized: string; runPage: number; candidates: string[];
    } = JSON.parse(row);
    assert.equal(id, cases[index].id);
    assert.equal(runPage, 1, id);
    assert.deepEqual(candidates, drivingCandidates(tokens(normalized)), id);
  }
});
