import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const sourcePin = 'bdde39264ee2e9b2d29d632d0f4d91ff03de4a9b';
// Keep pinned SQL construction independent of the live source parsing in d3r/path.ts.
export const sources = {
  page: 'server/src/messages/search/page.sql',
  engine: 'server/src/messages/search/d3r.rs',
  search: 'server/src/messages/search.rs',
} as const;
export const variants = ['V0', 'V1', 'Vf', 'V2', 'V3a', 'V3b', 'V4'] as const;
export type Variant = typeof variants[number];
export type Pages = Record<Variant, string>;
const root = new URL('../../../', import.meta.url);
export const checkout = fileURLToPath(root);
const pinnedBytes = (path: string, revision = sourcePin) =>
  execFileSync('git', ['-C', checkout, 'show', `${revision}:${path}`]);
export const pinned = (path: string, revision = sourcePin) => pinnedBytes(path, revision).toString('utf8');

const reviewedRevisions = [
  // PR 1459 changes only test-gated Edit term maintenance, leaving the Search read path unchanged.
  '1dc80b73f5cc328c9fbc0b6e5a027f28e6dca264',
];

// Edit changes the writer and hit hydration. The diagnostic runs only the candidate page SQL.
const candidatePageSources = new Map<string, string>([
  [sources.engine, '5d21095f7a6c594eee88f0aae1bae980589cb54b0e878f9f626218a261319684'],
  [sources.search, '165291fc174b648baaa96da8bbba92694607ed00c6ac01a4178a2f97234dde68'],
]);

export function assertSourceDriftFree(readCheckout = (path: string) => readFileSync(new URL(path, root))) {
  for (const path of [sources.page, sources.engine, sources.search]) {
    const actual = readCheckout(path);
    const revisions = path === sources.page ? [sourcePin] : [sourcePin, ...reviewedRevisions];
    assert.ok(revisions.some(revision => actual.equals(pinnedBytes(path, revision))) ||
      candidatePageSources.get(path) === createHash('sha256').update(actual).digest('hex'),
      `Source drift at ${path}; the plans require a new pin or a reviewed revision`);
  }
}

const driverEnd = '),\nother_terms AS MATERIALIZED (';
const driverReference = '(SELECT term FROM driving)';
const types = 'uuid, uuid[], text[], text[], text, uuid, bigint';
export const parameterTypes = (variant: string) => variant === 'V0' ? types.replace('text[]', 'text') : types;

export function buildPages(): Pages {
  const V1 = pinned(sources.page);
  const [selection, page] = V1.split(driverEnd);
  assert.ok(selection.startsWith('--') && page && V1.split(driverEnd).length === 2, 'Unexpected driving boundary');
  const comment = selection.slice(0, selection.indexOf('WITH driving'));
  const count = selection.slice(selection.indexOf('        SELECT count(*)'), selection.indexOf('\n    ) counted'));
  assert.equal(count.match(/LIMIT 16384/g)?.length, 2);
  assert.equal(page.split(driverReference).length, 3);

  const V0 = comment + `WITH other_terms AS MATERIALIZED (
    SELECT coalesce(array_agg(DISTINCT substr(token, position, 3) COLLATE pg_catalog."C") FILTER (
        WHERE substr(token, position, 3) COLLATE pg_catalog."C" <> $3 COLLATE pg_catalog."C"), '{}') AS terms
    FROM unnest($4::text[]) AS query(token)
    CROSS JOIN LATERAL generate_series(1, greatest(char_length(token) - 2, 1)) AS positions(position)
    WHERE char_length(token) >= 2` + page.slice(page.indexOf('\n),\ncandidates')).replaceAll(driverReference, '$3');
  assert.equal(V0, pinned(sources.page, sourcePin + '^'), 'V0 differs from the pinned parent');

  const single = `    SELECT ($3::text[])[1] AS term WHERE cardinality($3) = 1`;
  const candidateStart = selection.indexOf('    SELECT candidate.term');
  assert.ok(candidateStart >= 0, 'Missing V2 candidate selection boundary');
  const V2 = selection.slice(0, candidateStart) + `${single}
    UNION ALL
    SELECT term FROM (
${selection.slice(candidateStart).split('\n').map(line => '    ' + line).join('\n').replace(
    'WHERE candidate.rank <= 8', 'WHERE candidate.rank <= 8 AND (SELECT cardinality($3) <> 1)')}
    ) ranked`;
  const runningCount = count.replaceAll('LIMIT 16384', 'LIMIT least(16384, prior.frequency)');
  const V4 = comment + `WITH RECURSIVE ranked AS MATERIALIZED (
    SELECT term COLLATE pg_catalog."C" AS term, rank
    FROM unnest($3::text[]) WITH ORDINALITY AS candidate(term, rank)
    WHERE rank <= 8
),
running(rank, term, frequency) AS (
    SELECT 0::bigint, NULL::text COLLATE pg_catalog."C", 16384::bigint
    UNION ALL
    SELECT candidate.rank,
        CASE WHEN prior.rank = 0 OR counted.frequency < prior.frequency THEN candidate.term ELSE prior.term END,
        least(prior.frequency, counted.frequency)
    FROM running prior
    JOIN ranked candidate ON candidate.rank = prior.rank + 1
    CROSS JOIN LATERAL (
${runningCount}
    ) counted
),
driving AS MATERIALIZED (
    SELECT term FROM running WHERE rank > 0 ORDER BY rank DESC LIMIT 1`;
  const finish = (driver: string) => driver + driverEnd + page;
  return {V0, V1, Vf: finish(comment + 'WITH driving AS MATERIALIZED (\n    SELECT ($3::text[])[1] AS term'),
    V2: finish(V2), V3a: finish(selection.replaceAll('LIMIT 16384', 'LIMIT 4096')),
    V3b: finish(selection.replaceAll('LIMIT 16384', 'LIMIT 1024')), V4: finish(V4)};
}

export function selectionSql<V extends string>(pages: Record<V, string>, variant: V) {
  if (variant === 'V0') return 'SELECT $3::text AS term;';
  return pages[variant].split(driverEnd)[0] + '\n)\nSELECT * FROM driving;';
}

export function probeListSql(page: string) {
  const boundary = '),\ncandidates AS MATERIALIZED (';
  assert.ok(page.includes(boundary));
  return page.split(boundary)[0] + ')';
}
