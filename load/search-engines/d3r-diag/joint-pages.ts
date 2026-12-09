import assert from 'node:assert/strict';
import { buildPages } from './variants.ts';

export const candidates = ['V2', 'V2+absence', 'Full'] as const;
export type Candidate = typeof candidates[number];
export type Arm = 'V0' | 'V1' | 'Vf' | Candidate;
export const hasAbsence = (arm: Arm) => arm === 'V2+absence' || arm === 'Full';

function replace(sql: string, from: string, to: string) {
  assert.equal(sql.split(from).length, 2, `Unexpected V2 SQL boundary: ${from}`);
  return sql.replace(from, () => to);
}

const ok = '(SELECT ok FROM absence_ok)';
const omitted = '(SELECT cardinality(terms) FROM omitted)';
const absence = `WITH RECURSIVE omitted AS MATERIALIZED (
    SELECT ARRAY(
        SELECT term FROM (
            SELECT substr(token, position, 3) COLLATE pg_catalog."C" AS term
            FROM unnest($4::text[]) AS query(token)
            CROSS JOIN LATERAL generate_series(1, greatest(char_length(token) - 2, 1)) AS positions(position)
            WHERE char_length(token) >= 2 AND (SELECT cardinality($3) = 8)
            EXCEPT
            SELECT term COLLATE pg_catalog."C" FROM unnest($3::text[]) AS ranked(term)
        ) difference ORDER BY term COLLATE pg_catalog."C"
    ) AS terms
),
absence_walk(position, present) AS (
    SELECT 0, true
    UNION ALL
    SELECT walk.position + 1, EXISTS (
        SELECT 1
        FROM unnest($2::uuid[]) AS absence_scope(channel_id)
        CROSS JOIN LATERAL (
            SELECT 1
            FROM message_search_terms absence_term
            WHERE absence_term.organization_id = $1 AND absence_term.channel_id = absence_scope.channel_id
                -- An InitPlan exposes the array element as an index parameter under RLS.
                AND absence_term.term = (SELECT omitted.terms[walk.position + 1]) COLLATE pg_catalog."C"
                AND (absence_term.created_at, absence_term.message_id) < ($5::text::timestamptz, $6::uuid)
            ORDER BY absence_term.created_at DESC, absence_term.message_id DESC
            LIMIT 1
        ) seek
    )
    FROM absence_walk walk CROSS JOIN omitted
    WHERE walk.present AND walk.position < cardinality(omitted.terms)
),
absence_ok AS MATERIALIZED (
    SELECT bool_and(present) AS ok FROM absence_walk
),
driving AS MATERIALIZED (`;

function withAbsence(sql: string) {
  sql = replace(sql, 'WITH driving AS MATERIALIZED (', absence);
  sql = replace(sql, 'WHERE cardinality($3) = 1', `WHERE cardinality($3) = 1 AND ${ok}`);
  sql = replace(sql, '(SELECT cardinality($3) <> 1)', `(SELECT cardinality($3) <> 1 AND ${ok})`);
  sql = replace(sql, '    SELECT c.channel_id, c.created_at, c.message_id, c.rank\n    FROM unnest($2::uuid[]) AS scope(channel_id)',
    `    SELECT c.channel_id, c.created_at, c.message_id, c.rank
    FROM (SELECT channel_id FROM unnest($2::uuid[]) AS scope(channel_id) WHERE ${ok} OFFSET 0) scope`);
  sql = replace(sql, '        FROM candidates c\n        WHERE NOT EXISTS (',
    `        FROM candidates c\n        WHERE ${ok} AND NOT EXISTS (`);
  sql = replace(sql, 'FROM candidates WHERE rank =', `FROM candidates WHERE ${ok} AND rank =`);
  sql = replace(sql, 'FROM bounded_page WHERE NOT (SELECT needed FROM fallback)',
    `FROM bounded_page WHERE ${ok} AND NOT (SELECT needed FROM fallback)`);
  return replace(sql, '    WHERE (SELECT needed FROM fallback)', `    WHERE ${ok} AND (SELECT needed FROM fallback)`);
}

function withOrderedPage(sql: string) {
  const start = sql.indexOf('bounded_page AS MATERIALIZED (');
  const end = sql.indexOf('fallback AS MATERIALIZED (');
  assert.ok(start >= 0 && end > start);
  const bounded = sql.slice(start, end);
  const probeStart = bounded.indexOf('            AND NOT EXISTS (');
  const probeEnd = bounded.indexOf('        ORDER BY c.created_at DESC');
  assert.ok(probeStart >= 0 && probeEnd > probeStart);
  // Keep other.term in the lookup key instead of letting the planner pull the
  // inner NOT EXISTS up into an anti join over the candidate's keys.
  const probe = replace(bounded.slice(probeStart, probeEnd), 'AND o.created_at = c.created_at AND o.message_id = c.message_id',
    'AND o.created_at = c.created_at AND o.message_id = c.message_id\n                    OFFSET 0').trim().replace(/^AND /, '');
  let ordered = replace(bounded, 'bounded_page AS', 'ordered_page AS');
  ordered = replace(ordered, bounded.slice(probeStart, probeEnd), '');
  ordered = replace(ordered, `WHERE ${ok} AND NOT EXISTS`, `WHERE ${ok} AND ${omitted} > 0 AND NOT EXISTS`);
  ordered = replace(ordered, '    ) c\n    CROSS JOIN LATERAL (', `        OFFSET 0
    ) c
    CROSS JOIN LATERAL (
        SELECT c.message_id AS checked_id
        WHERE ${probe}
        OFFSET 0
    ) checked
    CROSS JOIN LATERAL (`);
  ordered = replace(ordered, 'm.id = c.message_id', 'm.id = checked.checked_id');
  const unordered = replace(replace(bounded, 'bounded_page AS', 'unordered_page AS'),
    `WHERE ${ok} AND NOT EXISTS`, `WHERE ${ok} AND ${omitted} = 0 AND NOT EXISTS`);
  return replace(sql, bounded, unordered + ordered + `bounded_page AS MATERIALIZED (
    SELECT * FROM unordered_page
    UNION ALL
    SELECT * FROM ordered_page
),
`);
}

export function jointPages(): Record<Arm, string> {
  const {V0, V1, Vf, V2} = buildPages();
  const early = withAbsence(V2);
  return {V0, V1, Vf, V2, 'V2+absence': early, Full: withOrderedPage(early)};
}
