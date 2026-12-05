import assert from 'node:assert/strict';
import { normalization, tokens, type Row } from '../d3r/path.ts';
import { literal } from '../seed.ts';
import { type Counts } from './census-rules.ts';
import { ownerSql, scopeArray, sqlArray, type Fixture, type FixtureScope } from './fixture.ts';
import { appQuery, type Query } from './psql.ts';
import type { Scope } from './plan.ts';

export function censusFixtureFacts(fixture: Fixture, query = ownerSql) {
  // The fixture owner is a superuser, so FORCE RLS does not limit this count.
  const facts = JSON.parse(query(fixture, `SELECT json_build_object(
    'messages', (SELECT count(*) FROM public.messages),
    'channels', (SELECT count(*) FROM public.channels WHERE organization_id = ${literal(fixture.organization)}
      AND id = ANY(${scopeArray(fixture, 224)})));`)) as {messages: number; channels: number};
  assert.deepEqual(facts, {messages: 580091, channels: 224}, 'Unexpected W1 fixture dimensions');
  return facts;
}

export function censusSql(query: Query, fixture: Fixture) {
  const run = (text: string) => appQuery(query, fixture, text);
  const inScope = (scope: FixtureScope) => `organization_id = ${literal(fixture.organization)}
    AND channel_id = ANY(${scopeArray(fixture, scope)})`;

  return {
    async sample() {
      const text = await run(`WITH sampled AS (
        SELECT id, body FROM public.messages WHERE ${inScope(224)}
        ORDER BY md5(id::text), id LIMIT 5000
      ) SELECT json_agg(public.fukulow_search_normalize(body) ORDER BY md5(id::text), id) FROM sampled;`);
      return JSON.parse(text) as string[];
    },
    async normalize(raw: string) {
      return tokens(JSON.parse(await run(`SELECT to_json(normalized) FROM (${normalization(raw)}) q;`)));
    },
    async counts(grams: string[], scope: Scope): Promise<Counts> {
      if (!grams.length) return {};
      const text = await run(`SELECT json_object_agg(g.gram, counts.n)
        FROM unnest(${sqlArray(grams)}) g(gram)
        CROSS JOIN LATERAL (
          SELECT count(*) AS n FROM public.message_search_terms
          WHERE ${inScope(scope)} AND term = g.gram COLLATE pg_catalog."C"
        ) counts;`);
      return JSON.parse(text);
    },
    async matches(words: string[], scope: FixtureScope, includeRows: boolean) {
      const text = await run(`WITH normalized AS MATERIALIZED (
        SELECT id, created_at, public.fukulow_search_normalize(body) AS body
        FROM public.messages WHERE ${inScope(scope)} AND NOT deleted
      ), hits AS MATERIALIZED (
        SELECT id, created_at FROM normalized
        WHERE NOT EXISTS (
          SELECT 1 FROM unnest(${sqlArray(words)}) q(token)
          WHERE strpos(normalized.body COLLATE pg_catalog."C", token) = 0
        )
      ) SELECT json_build_object('count', (SELECT count(*) FROM hits),
        'rows', ${includeRows ? `(SELECT coalesce(json_agg(json_build_array(id,
          to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
          ORDER BY created_at DESC, id DESC), '[]') FROM
          (SELECT id, created_at FROM hits ORDER BY created_at DESC,id DESC LIMIT 101) first_hits)` : "'[]'::json"});`);
      return JSON.parse(text) as {count: number; rows: Row[]};
    },
  };
}
