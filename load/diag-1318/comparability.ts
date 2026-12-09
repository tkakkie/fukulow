import assert from 'node:assert/strict';
import { drivingCandidates, tokens } from '../search-engines/d3r/path.ts';
import { execute, prepare } from '../search-engines/d3r-diag/arguments.ts';
import { grams } from '../search-engines/d3r-diag/census-rules.ts';
import { planFacts, readExplain } from '../search-engines/d3r-diag/explain.ts';
import type { Counters, Fixture } from '../search-engines/d3r-diag/fixture.ts';
import { anchors } from '../search-engines/d3r-diag/plan.ts';
import { transaction } from '../search-engines/d3r-diag/psql.ts';
import { fingerprintV1 } from '../search-engines/d3r-diag/validity.ts';
import { assertSourceDriftFree, pinned, sources } from '../search-engines/d3r-diag/variants.ts';
import { literal } from '../search-engines/seed.ts';
import { targetTerms, termsTolerance } from './plan.ts';

const queries = {T1: anchors.T1, T4a: anchors.T4a, L1: anchors.L1};
const anchorTerms = grams(Object.values(queries).flatMap(query => tokens(query.toLowerCase())));
const gramList = anchorTerms.map(literal).join(',');
const lookup = 'CREATE UNIQUE INDEX message_search_terms_lookup ON public.message_search_terms USING btree ' +
  '(organization_id, channel_id, term, created_at DESC, message_id DESC)';
type Sql = (query: string) => string;
type Profile = {messages: number; terms: number; grams: Record<string, number>};
export type SearchEvidence = {index: string; anchors: Record<string, Counters>; tail: Profile; stageSTail: Profile; app: Profile};

export function lookupDefinition(sql: Sql) {
  return sql(`SELECT pg_get_indexdef(i.indexrelid) FROM pg_index i
    JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attname='term'
    JOIN pg_class c ON c.oid=i.indrelid
    WHERE i.indexrelid=to_regclass('public.message_search_terms_lookup')
    AND i.indrelid='public.message_search_terms'::regclass AND i.indisvalid AND i.indisready
    AND c.relrowsecurity AND c.relforcerowsecurity AND a.attstattarget=0;`);
}

export function anchorFingerprints(sql: Sql, fixture: {organization: string; channels: string[]}, revision: string) {
  const page = pinned(sources.page);
  assertSourceDriftFree(path => Buffer.from(pinned(path, revision)));
  const target = {organization: fixture.organization, channels: {224: fixture.channels}} as Fixture;
  return Object.fromEntries(Object.entries(queries).map(([id, query]) => {
    const words = tokens(query.toLowerCase());
    const statement = execute(target, 224, words, drivingCandidates(words), 'V1');
    const explain = sql(`${transaction(target, 'guard')}
      SET LOCAL ROLE fukulow_app;
      ${prepare(page, 'V1')}
      EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${statement};
      ROLLBACK;`);
    return [id + '-224-V1', planFacts(readExplain(explain)).counters];
  }));
}

export function termProfile(sql: Sql, rows: string) {
  return JSON.parse(sql(`WITH terms AS MATERIALIZED (${rows}), counts AS (
    SELECT term, count(*) AS n FROM terms WHERE term IN (${gramList}) GROUP BY term
  )
  SELECT json_build_object('messages', count(DISTINCT message_id), 'terms', count(*),
    'grams', COALESCE((SELECT json_object_agg(term, n) FROM counts), '{}')) FROM terms;`)) as Profile;
}

export function checkSearchEvidence(evidence: SearchEvidence, small = false) {
  assert.equal(evidence.index, lookup, 'Stage S lookup index definition or validity drift');
  if (!small) assert.deepEqual(evidence.anchors, Object.fromEntries(Object.keys(queries)
    .map(id => id + '-224-V1').map(id => [id, fingerprintV1[id as keyof typeof fingerprintV1]])), 'Stage S anchor fingerprint drift');
  const {tail, stageSTail, app} = evidence;
  for (const {messages, terms, grams: observed} of [tail, stageSTail, app]) {
    assert.ok(Number.isSafeInteger(messages) && messages > 0 && Number.isSafeInteger(terms) && terms > 0 &&
      observed && Object.entries(observed).every(([term, n]) => anchorTerms.includes(term) &&
        Number.isSafeInteger(n) && n > 0 && n <= messages), 'unreadable nonvisible term profile');
  }
  if (small) return;
  assert.ok(tail.messages >= 18_000 && tail.messages <= 18_091 && stageSTail.messages === 18_000 &&
    app.messages === 1_000, 'nonvisible pages do not contain the expected Send population');
  for (const profile of [tail, stageSTail, app]) {
    const perSend = profile.terms / profile.messages;
    assert.ok(Math.abs(perSend - targetTerms) <= targetTerms * termsTolerance, 'nonvisible terms per Send drift');
    // Per-Message gram prevalence, with an absolute 8-point cap for the 1,000-Send app sample.
    for (const term of anchorTerms) assert.ok(Math.abs((profile.grams[term] ?? 0) / profile.messages -
      (stageSTail.grams[term] ?? 0) / stageSTail.messages) <= .08, `nonvisible anchor gram drift for ${term}`);
  }
}
