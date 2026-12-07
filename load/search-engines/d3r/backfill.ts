import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { literal, org } from '../seed.ts';
import { scopeContext } from './path.ts';
import type { Sql } from './engine.ts';

const batchSize = 5_000;
const fixtureOrganizations = [1, 2, 3];
const initialID = '00000000-0000-0000-0000-000000000000';
const fromScope = (o: number, after: string) =>
  `organization_id = '${org(o)}' AND id > ${literal(after)}::uuid`;

export function expectedTerms(normalized: string) {
  const chars = [...normalized];
  const grams = new Map<string, Buffer>();
  for (let i = 0; i < chars.length - 1; i++) {
    const pair = chars[i] + chars[i + 1];
    if (!grams.has(pair)) grams.set(pair, Buffer.from(pair));
    if (i + 2 < chars.length) {
      const triple = pair + chars[i + 2];
      if (!grams.has(triple)) grams.set(triple, Buffer.from(triple));
    }
  }
  const h = createHash('sha256');
  for (const [value, bytes] of [...grams].sort((a, b) => a[1].compare(b[1]))) {
    h.update(String([...value].length)).update(bytes);
  }
  return { count: grams.size, sha256: h.digest('hex') };
}

// Backfill uses the batched reference insert. The server test
// send_and_idempotent_resend_match_existing_search_term_insertion checks that it writes the same rows as send.
export function insertSql(engine: string, o: number, after: string) {
  const statement = engine.match(/\bfn insert_terms\([^{}]+\{\s*sqlx::query\(\s*"(INSERT INTO message_search_terms [^"]+)"/)?.[1];
  assert.ok(statement && statement.includes('m.organization_id=$1 AND m.id=ANY($2) AND NOT m.deleted')
    && statement.includes('public.fukulow_search_terms(m.body)'), 'Reference term insertion in insert_terms changed');
  return `WITH batch AS MATERIALIZED (
    SELECT id FROM public.messages WHERE ${fromScope(o, after)} ORDER BY id LIMIT ${batchSize}
  ), inserted AS (
    ${statement.replace('$1', `'${org(o)}'`).replace('$2', 'ARRAY(SELECT id FROM batch)')}
    RETURNING 1
  )
  SELECT json_build_array((SELECT max(id::text) FROM batch), (SELECT count(*) FROM inserted));`;
}

const rowCounts = `SELECT json_build_object(
  'termRows', (SELECT count(*) FROM public.message_search_terms),
  'tableBytes', pg_table_size('public.message_search_terms'),
  'indexes', (SELECT json_object_agg(indexrelid::regclass::text, pg_relation_size(indexrelid))
    FROM pg_index WHERE indrelid = 'public.message_search_terms'::regclass)
);`;

// Aggregate the heap once, then page the Message evidence through a cursor.
// Full-key matches and the unfiltered term count also reject rows under orphaned or wrong keys.
const declareVerification = `BEGIN READ ONLY;
SET LOCAL statement_timeout = '55min';
SET LOCAL work_mem = '64MB';
SET LOCAL cursor_tuple_fraction = 1.0;
SET LOCAL enable_indexscan = off;
SET LOCAL enable_indexonlyscan = off;
SET LOCAL enable_bitmapscan = off;
DECLARE term_verification NO SCROLL CURSOR FOR
WITH actual AS MATERIALIZED (
  SELECT organization_id, channel_id, created_at, message_id, count(*) AS rows,
    encode(sha256(convert_to(string_agg(length(term)::text || term, '' ORDER BY term), 'UTF8')), 'hex') AS digest
  FROM public.message_search_terms
  GROUP BY organization_id, channel_id, created_at, message_id
)
SELECT json_build_array(CASE WHEN m.deleted THEN '' ELSE public.fukulow_search_normalize(m.body) END,
  coalesce(a.rows, 0), a.digest)
FROM public.messages m LEFT JOIN actual a
  ON (a.organization_id, a.channel_id, a.created_at, a.message_id) = (m.organization_id, m.channel_id, m.created_at, m.id)
WHERE m.organization_id IN (${fixtureOrganizations.map(o => literal(org(o))).join(', ')}) AND m.id > '${initialID}';`;

type VerificationSql = (text: string, timeoutMs?: number) => Promise<string>;
const verificationFetchTimeoutMs = 60 * 60_000;

export async function verifyTerms(sql: VerificationSql, expectedRows: number, termRows: number) {
  let checked = 0;
  let sum = 0;
  let mismatches = 0;
  await sql(declareVerification);
  try {
    for (;;) {
      const text = await sql(`FETCH FORWARD ${batchSize} FROM term_verification;`, verificationFetchTimeoutMs);
      if (!text) break;
      for (const line of text.split('\n')) {
        const [normalized, count, digest]: [string, number, string | null] = JSON.parse(line);
        const expected = expectedTerms(normalized);
        if (count !== expected.count || digest !== (expected.count ? expected.sha256 : null)) mismatches++;
        checked++;
        sum += expected.count;
      }
    }
  } catch (error) {
    // A failed psql session has already lost its cursor and local settings.
    await sql('ROLLBACK;').catch(() => {});
    throw error;
  }
  await sql('ROLLBACK;');
  return { checked, expectedTermRows: sum, mismatches,
    equal: checked === expectedRows && sum === termRows && mismatches === 0 };
}

export async function backfill(owner: VerificationSql, app: Sql, engine: string, expectedRows: number) {
  const oldLsn = await owner('SELECT pg_current_wal_insert_lsn();');
  const start = performance.now();
  let inserted = 0;
  for (const o of fixtureOrganizations) {
    let after = initialID;
    for (;;) {
      const output = await app(`BEGIN;
${scopeContext(o)}
SET LOCAL statement_timeout = 0;
${insertSql(engine, o, after)}
COMMIT;`);
      const [last, rows]: [string | null, number] = JSON.parse(output.split('\n').at(-1)!);
      inserted += rows;
      if (!last) break;
      after = last;
    }
  }
  const durationMs = performance.now() - start;
  const walBytes = Number(await owner(`SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), ${literal(oldLsn)});`));
  const stats: {termRows: number; tableBytes: number; indexes: Record<string, number>} = JSON.parse(await owner(rowCounts));
  const verifyStart = performance.now();
  const verification = await verifyTerms(owner, expectedRows, stats.termRows);
  return { durationMs, walBytes, inserted, ...stats,
    verification: {...verification, durationMs: performance.now() - verifyStart, equal: verification.equal && inserted === stats.termRows} };
}

export type BackfillRecord = Awaited<ReturnType<typeof backfill>>;
type TermVerification = Awaited<ReturnType<typeof verifyTerms>>;

export function termEvidence(record: Partial<TermVerification> | undefined) {
  return record && typeof record.equal === 'boolean' &&
    [record.checked, record.expectedTermRows, record.mismatches].every(n => Number.isSafeInteger(n) && n! >= 0);
}

export function termsMatch(record: TermVerification, messages: number, termRows: number) {
  return record.equal && record.checked === messages && record.expectedTermRows === termRows && record.mismatches === 0;
}

export function verifiedBackfill(record: Partial<BackfillRecord> | undefined, messages: number) {
  return record?.indexes && Object.keys(record.indexes).length === 1 &&
    Number.isFinite(record.durationMs) && record.durationMs! >= 0 &&
    [record.walBytes, record.tableBytes, record.termRows, record.inserted, record.indexes.message_search_terms_lookup]
      .every(n => Number.isSafeInteger(n) && n! > 0) &&
    record.inserted === record.termRows && termEvidence(record.verification) &&
    termsMatch(record.verification!, messages, record.termRows!);
}
