import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hash } from '../manifest.ts';
import { literal, member, org, trimQuery } from '../seed.ts';

// The manifests record this original query path separately from live source hashes.
export const queryPathSources = {
  engine: 'server/src/messages/search/d3r.rs',
  page: 'server/src/messages/search/page.sql',
  search: 'server/src/messages/search.rs',
  channels: 'server/src/channels.rs',
  auth: 'server/src/auth.rs',
  authorization: 'server/src/auth/authorization.rs',
  context: 'server/src/database/context.rs',
} as const;
export const sources = {
  ...queryPathSources,
  channelVisibility: 'server/src/channels/visibility.rs',
  authCredential: 'server/src/auth/credential.rs',
  authError: 'server/src/auth/error.rs',
  authIdentity: 'server/src/auth/identity.rs',
  organizationAuth: 'server/src/auth/organization_auth.rs',
  memberQueries: 'server/src/auth/member_queries.rs',
  organizations: 'server/src/auth/organizations.rs',
} as const;
const root = new URL('../../../', import.meta.url);
export const readSource = (path: string) => readFileSync(new URL(path, root), 'utf8');
function required(pattern: RegExp, text: string) {
  const value = text.match(pattern)?.[1];
  assert.ok(value, `Production source no longer matches ${pattern.source}`);
  return value;
}
const engineSource = readSource(sources.engine);
const searchSource = readSource(sources.search);
const visibilitySource = readSource(sources.channelVisibility);
const memberSource = readSource(sources.memberQueries);
export const pageSize = Number(required(/const PAGE_SIZE: usize = (\d+);/, searchSource));
export const shortError = required(/fn query_too_short\(\)[\s\S]*?ApiError\(StatusCode::BAD_REQUEST, "([^"]+)"/, searchSource);
const minimumScalars = Number(required(/\.filter\(\|token\| token\.chars\(\)\.count\(\) >= (\d+)\)/, engineSource));
const candidateLimit = Number(required(/const DRIVING_CANDIDATE_LIMIT: usize = (\d+);/, engineSource));
export const actors = [1, 2, 3, 4, 5, 6] as const;
export const firstPosition = ['infinity', 'ffffffff-ffff-ffff-ffff-ffffffffffff'] as const;
export type Position = readonly [at: string, id: string];
export type Row = [id: string, at: string];
export type Actor = readonly [organization: number, member: number];
export type Context = number | null | '';

export function productionPath() {
  const hashes = Object.fromEntries(Object.values(sources).map(path => [path, hash(readSource(path))]));
  const page = readSource(sources.page).trim().replace(/;$/, '');
  return { hashes, page };
}

export function tokens(normalized: string) {
  return normalized.split(/\p{White_Space}+/u).filter(Boolean);
}

export function drivingCandidates(words: string[]) {
  const tokens = words.map(word => [...word]);
  let longest: string[] = [];
  const tails: string[] = [];
  const bigrams: string[] = [];
  const remaining: {gram: string; digit: boolean; spacing: number; token: number; position: number}[] = [];
  for (const [token, scalars] of tokens.entries()) {
    if (scalars.length >= longest.length) longest = scalars;
    if (scalars.length === 2) bigrams.push(scalars.join(''));
    if (scalars.length >= 3) tails.push(scalars.slice(-3).join(''));
    for (let position = 0; position < scalars.length - 3; position++) {
      const gram = scalars.slice(position, position + 3).join('');
      remaining.push({gram, digit: /[0-9]/.test(gram), spacing: position ? position & -position : Infinity,
        token, position});
    }
  }
  if (longest.length < minimumScalars) return [];
  remaining.sort((a, b) => Number(b.digit) - Number(a.digit) || b.spacing - a.spacing ||
    a.token - b.token || a.position - b.position);
  return [...new Set([longest.slice(0, 3).join(''), ...tails, ...bigrams, ...remaining.map(row => row.gram)])]
    .slice(0, candidateLimit);
}

const whitespaces = Array.from({length: 0x3001}, (_, i) => String.fromCodePoint(i))
  .filter(char => /\p{White_Space}/u.test(char));
const whitespacePattern = `('[' || ${whitespaces.map(char => `chr(${char.codePointAt(0)})`).join(' || ')} || ']+')`;
export const begin = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;";
export const genericPlan = required(/sqlx::query\("(SET LOCAL plan_cache_mode = [^"]+)"\)/, engineSource) + ';';
export const searchTimeout = required(/sqlx::query\("(SET LOCAL statement_timeout = [^"]+)"\)/, searchSource) + ';';
const normalizeSql = required(/sqlx::query_scalar\("(SELECT public\.fukulow_search_normalize\(\$1\))"\)/, engineSource);
const activeMembers = required(/const ACTIVE_MEMBERS_SQL: &str = "([^"]+)"/, memberSource);
const memberSql = required(/format!\("(\{ACTIVE_MEMBERS_SQL\} AND id = .*?)\{locking\}"\)/, memberSource)
  .replace('{ACTIVE_MEMBERS_SQL}', activeMembers);
const visibleSql = required(/fn visible_channel_sql\(\)[\s\S]*?format!\(\s*"([^"]+)"/, visibilitySource)
  .replace(/\\\n\s*/g, ' ')
  .replace('{public_roles}', "'owner','admin','member'")
  .replace('{explicit_roles}', "'owner','admin','member','guest'");
const unfilteredScopeSql = required(/fn search_scopes_sql\([\s\S]*?\n    format!\(\s*"([^"]+)"/, visibilitySource)
  .replace(/\\\n\s*/g, ' ').replace('{filter}', '').replace('{}', memberSql).replace('{}', visibleSql);

export const scopeContext = (context: Context) => context === null ? ''
  : `SELECT set_config('fukulow.organization_id', ${literal(context === '' ? '' : org(context))}, true);`;

// Same active Membership and shared Channel/DM grant predicate as search_scopes.
// The revision is captured by authentication in production. Fixture Members 5
// and 6 have revision 1 after deactivation; all other fixture Members have 0.
export function scopeSql([o, actor]: Actor, revision = actor === 5 || actor === 6 ? 1 : 0) {
  const scope = unfilteredScopeSql
    .replaceAll('$1', literal(org(o))).replace('$2', literal(member(o, actor))).replace('$3', String(revision));
  return `SELECT COALESCE(array_agg(c.id) FILTER (WHERE c.id IS NOT NULL), '{}') AS scopes,
    count(*) > 0 AS current_member FROM (${scope}) c`;
}

export function normalization(raw: string) {
  return normalizeSql.replace('$1', literal(trimQuery(raw))) + ' AS normalized';
}

// pgbench uses bound psql variables in prepared mode. Its tokenization uses
// the same scalar whitespace set and candidate order as the Rust path.
// pgbench in prepared mode turns every `:name`, even inside a string literal,
// into a parameter, so the page's to_char format (HH24:MI:SS) would gain
// untyped parameters. Spell its colons as chr(58): the constant folds at plan
// time, so the executed statement does the same work.
export const pgbenchFormat = (page: string) => {
  const format = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
  assert.equal(page.split(format).length - 1, 1, 'Page SQL timestamp format changed');
  const bound = page.replace(format, `('YYYY-MM-DD"T"HH24' || chr(58) || 'MI' || chr(58) || 'SS.US"Z"')`);
  const literals = bound.match(/'(?:[^']|'')*'/g) ?? [];
  assert.ok(!literals.some(text => /:[A-Za-z_]/.test(text)), 'Page SQL has a pgbench variable inside a string literal');
  return bound;
};

export function benchmarkCandidateStep(normalizedQuery: string) {
  return `WITH normalized(query) AS MATERIALIZED (
  ${normalizedQuery}
), words AS (
  SELECT token, position
  FROM normalized CROSS JOIN LATERAL regexp_split_to_table(query COLLATE pg_catalog."C", ${whitespacePattern})
    WITH ORDINALITY AS words(token, position)
  WHERE token <> ''
), longest AS (
  SELECT token FROM words ORDER BY char_length(token) DESC, position DESC LIMIT 1
), grams AS (
  SELECT left(token, 3) AS gram, 0 AS priority, false AS digit, 0 AS spacing,
    0 AS token_position, 0 AS scalar_position
  FROM longest WHERE char_length(token) >= ${minimumScalars}
  UNION ALL
  SELECT right(token, 3), 1, false, 0, position, 0 FROM words WHERE char_length(token) >= 3
  UNION ALL
  SELECT token, 2, false, 0, position, 0 FROM words WHERE char_length(token) = 2
  UNION ALL
  SELECT gram, 3, gram COLLATE pg_catalog."C" ~ '[0-9]',
    CASE WHEN start = 0 THEN 2147483647 ELSE start & -start END, position, start
  FROM words CROSS JOIN LATERAL generate_series(0, char_length(token) - 4) AS starts(start)
  CROSS JOIN LATERAL (SELECT substr(token, start + 1, 3) AS gram) candidate
), distinct_grams AS (
  SELECT DISTINCT ON (gram COLLATE pg_catalog."C") grams.* FROM grams
  ORDER BY gram COLLATE pg_catalog."C", priority, digit DESC, spacing DESC, token_position, scalar_position
)
SELECT (:current_member::int = 1 AND cardinality(:scopes::uuid[]) > 0
    AND coalesce((SELECT char_length(token) >= ${minimumScalars} FROM longest), false))::int AS run_page,
  CASE WHEN :current_member::int = 0 THEN 'organization_unavailable'
       WHEN NOT coalesce((SELECT char_length(token) >= ${minimumScalars} FROM longest), false) THEN '${shortError}'
       ELSE 'accepted' END AS outcome,
  ARRAY(SELECT gram FROM distinct_grams
        ORDER BY priority, digit DESC, spacing DESC, token_position, scalar_position LIMIT ${candidateLimit}) AS driving_candidates,
  ARRAY(SELECT token FROM words ORDER BY position) AS tokens,
  '${org(1)}' AS organization, '${firstPosition[0]}' AS before_at,
  '${firstPosition[1]}' AS before_id, ${pageSize} AS size`;
}

export function benchmarkScript(page: string, raw: string, recordOutcome = false) {
  const boundPage = pgbenchFormat(page).replace(/\$([1-7])\b/g, (_, n: string) =>
    [':organization', ':scopes', ':driving_candidates', ':tokens', ':before_at', ':before_id', ':size::bigint'][Number(n) - 1]);
  return `${begin}
${scopeContext(1)}
${searchTimeout}
SELECT scopes, current_member::int AS current_member, ${literal(trimQuery(raw))} AS raw_query
  FROM (${scopeSql([1, 2])}) scope \\gset
${genericPlan}
${benchmarkCandidateStep(normalizeSql.replace('$1', ':raw_query'))} \\gset
\\if :run_page
${boundPage};
\\endif
COMMIT;${recordOutcome ? '\n\\shell echo d3r-outcome :outcome' : ''}`;
}
