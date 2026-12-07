import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { prepare } from '../d3r/engine.ts';
import { drivingCandidates, firstPosition, normalization, pageSize, productionPath, shortError,
  tokens, type Position, type Row } from '../d3r/path.ts';
import { sqlArray } from '../d3r-diag/fixture.ts';
import { readExplain, type ExplainNode } from '../d3r-diag/explain.ts';
import { appQuery, transaction, withPsql, type Query, type Target } from '../d3r-diag/psql.ts';
import { literal } from '../seed.ts';
import { clients } from './config.ts';

export type Case = { channels: string[]; words: string[]; before: Position };
export type Counters = { checked: number; positive: number; dirty: number; rechecked: number };
export type Page = { rows: Row[]; work: Counters; phaseMs?: { filter: number; messages: number } };
export type OraclePage = { count: number; rows: Row[] };
export class PageTimeout extends Error {}
const cancelled = (error: string) => error.includes('SQLSTATE 57014');

const format = `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const signature = '(uuid, uuid[], text[], timestamptz, uuid, int)';
const args = (target: Target, c: Case) => [literal(target.organization), sqlArray(c.channels, 'uuid'),
  sqlArray(c.words), ...c.before.map(literal), pageSize].join(', ');
const page = (profile: boolean) => `
WITH input AS MATERIALIZED (
  SELECT block_filter.hashes(ARRAY(SELECT gram FROM unnest($3) token
    CROSS JOIN LATERAL block_filter.grams(token) gram)) AS hashes
), pages AS MATERIALIZED (
  SELECT channel.*
  FROM (SELECT DISTINCT unnest($2) AS id) scope CROSS JOIN input
  CROSS JOIN LATERAL block_filter.channel_page($1, scope.id, $3, input.hashes, $4, $5, $6 + 1, ${profile}) channel
), hits AS (
  SELECT hit.* FROM pages CROSS JOIN LATERAL unnest(ids, dates) hit(id, created_at)
  ORDER BY created_at DESC, id DESC LIMIT $6 + 1
)
SELECT json_build_object(
  'rows', coalesce((SELECT json_agg(json_build_array(id, ${format}) ORDER BY created_at DESC, id DESC) FROM hits), '[]')${profile ? `,
  'work', (SELECT json_build_object('checked', coalesce(sum(checked), 0), 'positive', coalesce(sum(positive), 0),
    'dirty', coalesce(sum(dirty_reads), 0), 'rechecked', coalesce(sum(rechecked), 0)) FROM pages),
  'phaseMs', (SELECT json_build_object('filter', coalesce(sum(filter_ms), 0),
    'messages', coalesce(sum(message_ms), 0)) FROM pages)` : ''})`;

const oracle = `
WITH visible AS MATERIALIZED (
  SELECT id, created_at, public.fukulow_search_normalize(body) AS body
  FROM public.messages WHERE organization_id = $1 AND channel_id = ANY($2) AND NOT deleted
    AND (created_at, id) < ($4, $5)
), matches AS MATERIALIZED (
  SELECT id, created_at FROM visible
  WHERE NOT EXISTS (SELECT 1 FROM unnest($3) token WHERE strpos(body COLLATE "C", token) = 0)
), hits AS (
  SELECT id, created_at FROM matches ORDER BY created_at DESC, id DESC LIMIT $6 + 1 OFFSET $7
)
SELECT json_build_object('count', (SELECT count(*) FROM matches),
  'rows', coalesce(json_agg(json_build_array(id, ${format}) ORDER BY created_at DESC, id DESC), '[]')) FROM hits`;

const prepares = {
  block: `PREPARE block_page${signature} AS ${page(false)};`,
  profile: `PREPARE block_profile${signature} AS ${page(true)};`,
  oracle: `PREPARE text_page(uuid, uuid[], text[], timestamptz, uuid, int, int) AS ${oracle};`,
  production: prepare(productionPath().page),
};
const preparedNames = { block: 'block_page', oracle: 'text_page', production: 'd3r_page' };

export async function wordsFor(query: Query, target: Target, raw: string) {
  const normalized = await appQuery(query, target, `SELECT to_json(normalized) FROM (${normalization(raw)}) q;`);
  const words = tokens(JSON.parse(normalized));
  return drivingCandidates(words).length ? { words } : { rejected: shortError };
}

export async function accepted(query: Query, target: Target, raw: string) {
  const parsed = await wordsFor(query, target, raw);
  assert.ok(parsed.words, `Unexpected Search rejection for ${raw}`);
  return parsed.words;
}

export const makeCase = (channels: string[], words: string[], before = firstPosition as Position): Case =>
  ({ channels, words, before });

export async function withPages<T>(target: Target, work: (block: (c: Case) => Promise<Page>,
  plain: (c: Case, skip?: number) => Promise<OraclePage>, query: Query) => Promise<T>,
  onCancelled?: (c: Case) => Promise<void>) {
  return (await withPsql(target, async query => {
    await query(prepares.block + prepares.profile + prepares.oracle);
    return work(
      async c => {
        const parameters = args(target, c);
        let result: string;
        try {
          result = await query(`${transaction(target, 'production')}
            EXECUTE block_page(${parameters});`, 10_000);
        } catch (error) {
          if (cancelled(String(error))) {
            await onCancelled?.(c);
            throw new PageTimeout('Prototype page cancelled (SQLSTATE 57014)', { cause: error });
          }
          throw error;
        }
        const profiled: Page = JSON.parse(await query(`SET LOCAL statement_timeout = '60s';
          EXECUTE block_profile(${parameters});\nCOMMIT;`, 65_000));
        assert.deepEqual(profiled.rows, JSON.parse(result).rows, 'Profiled page changed the candidate results');
        return profiled;
      },
      async (c, skip = 0) => JSON.parse(await appQuery(query, target, `EXECUTE text_page(${args(target, c)}, ${skip});`)),
      query,
    );
  })).result;
}

const explained = 'EXPLAIN (ANALYZE, BUFFERS, SETTINGS, TIMING OFF, FORMAT JSON)';

export async function diagnoseCancellation(target: Target, c: Case) {
  const capture = async <T>(prepare: string, statement: string, parse: (raw: string) => T) => {
    try {
      const raw = (await withPsql(target, query => query(`${transaction(target, 'guard')}
        ${prepare}\n${statement};\nCOMMIT;`, 65_000))).result;
      return parse(raw);
    } catch (error) {
      return { error: String(error) };
    }
  };
  const parameters = args(target, c);
  const explain = await capture(prepares.block, `${explained} EXECUTE block_page(${parameters})`, readExplain);
  const profile = await capture(prepares.profile, `EXECUTE block_profile(${parameters})`, raw => JSON.parse(raw) as Page);
  return { explain, profile };
}

export async function verifyBlockPlan(target: Target, channel: string) {
  return (await withPsql(target, async query => {
    const raw = await query(`${transaction(target, 'production')}
      SET LOCAL enable_sort = off;
      PREPARE block_probe(uuid, uuid, bigint[], timestamptz, timestamptz, bigint, timestamptz) AS
      SELECT * FROM block_filter.next_block($1, $2, $3, $4, $5, $6, $7);
      EXPLAIN (ANALYZE, BUFFERS, SETTINGS, VERBOSE, TIMING OFF, FORMAT JSON)
      EXECUTE block_probe(${literal(target.organization)}, ${literal(channel)},
        block_filter.hashes(ARRAY['確認']), 'infinity', 'infinity', 9223372036854775807, '-infinity');`);
    const proof = JSON.parse(await query(`SELECT json_build_array(current_user, current_setting('plan_cache_mode'),
        generic_plans, custom_plans, (SELECT proconfig FROM pg_proc WHERE oid =
          'block_filter.channel_page(uuid, uuid, text[], bigint[], timestamptz, uuid, int, boolean)'::regprocedure))
      FROM pg_prepared_statements WHERE name = 'block_probe';\nCOMMIT;`));
    assert.deepEqual(proof, ['fukulow_app', 'force_generic_plan', 1, 0, ['enable_sort=off']]);
    const explain = readExplain(raw);
    const root = explain.Plan as ExplainNode & { Output?: string[] };
    let node: ExplainNode = root;
    assert.equal(node['Node Type'], 'Limit');
    while (['Limit', 'Result'].includes(node['Node Type']) && node.Plans?.length === 1) node = node.Plans[0];
    const scan = node as ExplainNode & { Filter?: string };
    assert.ok(scan['Node Type'] === 'Index Scan' && scan['Index Name'] === 'blocks_newest' && !scan.Plans?.length &&
      scan['Index Cond']?.includes('$7') && scan['Index Cond'].includes('$6') && scan.Filter?.includes('get_bit') &&
      root.Output?.length === 4 && !root.Output.some(column => column.endsWith('.bits')),
      `Expected a bounded blocks_newest index scan without Sort or projected bits: ${raw}`);
    return { proof, explain };
  })).result;
}

export type Sample =
  | { status: 'ok'; ms: number; buffers: { hit: number; read: number }; explain: ReturnType<typeof readExplain> }
  | { status: 'cancelled' | 'invalid'; ms: number; error: string };

export async function measure(target: Target, c: Case, engine: 'block' | 'production'): Promise<Sample[]> {
  const go = Promise.withResolvers<void>();
  const ready = Array.from({ length: clients }, () => Promise.withResolvers<void>());
  const params = engine === 'block' ? args(target, c) : [literal(target.organization),
    sqlArray(c.channels, 'uuid'), sqlArray(drivingCandidates(c.words)), sqlArray(c.words),
    ...c.before.map(literal), pageSize].join(', ');
  const execute = `${explained} EXECUTE ${preparedNames[engine]}(${params});`;
  const attempts = ready.map(async latch => {
    let started: number | undefined;
    try {
      return (await withPsql(target, async query => {
        const proof = await query(`${transaction(target, 'production')}
          SELECT json_build_array(current_user, current_setting('statement_timeout'), current_setting('plan_cache_mode'),
            current_setting('track_io_timing'));
          ${prepares[engine]}`);
        assert.deepEqual(JSON.parse(proof), ['fukulow_app', '2s', 'force_generic_plan', 'on']);
        latch.resolve();
        await go.promise;
        started = performance.now();
        const raw = await query(execute, 10_000);
        const ms = performance.now() - started;
        const explain = readExplain(raw);
        const generic = JSON.parse(await query(`SELECT json_build_array(generic_plans, custom_plans)
          FROM pg_prepared_statements WHERE name = ${literal(preparedNames[engine])};\nCOMMIT;`));
        assert.ok(isDeepStrictEqual(generic, [1, 0]), 'Expected one generic plan and no custom plans');
        return { status: 'ok', ms, explain,
          buffers: { hit: explain.Plan['Shared Hit Blocks'] ?? 0, read: explain.Plan['Shared Read Blocks'] ?? 0 } } as const;
      })).result;
    } catch (failure) {
      const error = String(failure);
      return { status: cancelled(error) ? 'cancelled' : 'invalid',
        ms: started === undefined ? 0 : performance.now() - started, error } as const;
    } finally {
      latch.resolve();
    }
  });
  await Promise.all(ready.map(latch => latch.promise));
  go.resolve();
  return Promise.all(attempts);
}
