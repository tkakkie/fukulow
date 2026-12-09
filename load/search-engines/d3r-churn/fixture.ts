import assert from 'node:assert/strict';
import { createReadStream, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { CommandTimeoutError, docker, save, SqlStatementTimeoutError } from '../bench.ts';
import { backfill, verifiedBackfill, verifyTerms } from './backfill.ts';
import { sources } from './product-search.ts';
import { pinnedSource } from './product.ts';
import { directRls, directRlsExpected, forceSearchRls, verifyRls } from '../d3r/rls.ts';
import { hash, appSessionSettings } from '../manifest.ts';
import { copySql, finishSql, fixtureSql, generate, literal, member, org } from '../seed.ts';
import { appSql, owner, type Names } from './cluster.ts';
import { db, full, sessionOverrides } from './design.ts';
import { authFixtureSources, migrationInputs } from './fixture-inputs.ts';
import { withSession } from './session.ts';

function authFixtureValue(path: string, declaration: RegExp) {
  const value = pinnedSource(path).match(declaration)?.[1];
  assert.ok(value, `Pinned auth test fixture is missing its synthetic credential in ${path}`);
  return value;
}

export const loadEmail = 'synthetic-1-1@example.invalid';
export const loadPassword = authFixtureValue(authFixtureSources.password, /^pub\(super\) const PASSWORD: &str = "([^"]+)";$/m);
const fixturePasswordHash = authFixtureValue(authFixtureSources.passwordHash, /^const ARGON2_053_PHC: &str = "([^"]+)";$/m);

export const normalizationSql = `BEGIN;
  WITH removed AS (
    DELETE FROM public.channel_message_sequences s
    WHERE NOT EXISTS (SELECT FROM public.messages m
      WHERE (m.organization_id, m.channel_id) = (s.organization_id, s.channel_id))
    RETURNING 1
  ), empty_topics AS (
    UPDATE public.topics t SET first_seq = NULL, last_seq = NULL, message_count = 0
    WHERE message_count <> 0 AND NOT EXISTS (SELECT FROM public.messages m
      WHERE (m.organization_id, m.channel_id, m.topic_id) = (t.organization_id, t.channel_id, t.id))
    RETURNING 1
  )
  SELECT jsonb_build_object('removedEmptyWatermarks', (SELECT count(*) FROM removed),
    'normalizedEmptyTopics', (SELECT count(*) FROM empty_topics));
  COMMIT;`;

const positionViolations = `WITH positions AS (
    SELECT organization_id, channel_id, min(seq) AS first, max(seq) AS last, count(*) AS n
    FROM public.messages GROUP BY organization_id, channel_id
  )
  SELECT count(*) FROM positions p
  FULL JOIN public.channel_message_sequences s USING (organization_id, channel_id)
  WHERE p.first IS DISTINCT FROM 1::bigint OR p.last IS DISTINCT FROM s.seq OR p.n IS DISTINCT FROM s.seq;`;

export function verifyMigrationHistory(resources: Names) {
  const error = 'Phase A requires valid SQLx migration history from the production migrate command';
  assert.equal(owner(resources, "SELECT to_regclass('public._sqlx_migrations') IS NOT NULL;"), 't', error);
  const expected = migrationInputs().map(({path, sha384}) => {
    const version = path.match(/\/(\d+)_/)![1];
    return `${version}|t|${sha384}`;
  }).join('\n');
  assert.ok(owner(resources, "SELECT version, success, encode(checksum, 'hex') FROM public._sqlx_migrations ORDER BY version;") === expected,
    error);
}

function verifyFixture(resources: Names, rows: number) {
  assert.equal(owner(resources, 'SELECT count(*) FROM public.messages WHERE NOT deleted;'), String(rows), 'Backfill Message count mismatch');
  assert.equal(owner(resources, 'SELECT count(*) FROM public.messages WHERE deleted;'), '0', 'Backfill contains deleted Messages');
  assert.equal(owner(resources, positionViolations), '0', 'Fixture Message positions do not cover each Channel watermark');
  const app = (text: string) => appSql(resources, text);
  const rls = verifyRls(app, {...appSessionSettings, jit: 'off'});
  // Very small smoke can have no Messages in Organization 2. Verify its control from the fixture count.
  const hasSecond = owner(resources, `SELECT EXISTS (SELECT FROM public.messages WHERE organization_id='${org(2)}');`) === 't';
  // The positive Organization 2 probe can scan past the Organization 1 term rows.
  const probe = directRls(text => app(`SET statement_timeout = ${sessionOverrides.fixtureRlsProbeSession.statement_timeout};\n${text}`));
  assert.equal(probe, hasSecond ? directRlsExpected : directRlsExpected.replace(`${org(2)}\nt|t`, `${org(2)}\nf|f`),
    'Organization RLS controls differ');
  return rls;
}

export function recordFixtureRls(resources: Names, rows: number, out: string) {
  try {
    save(`${out}/rls.json`, verifyFixture(resources, rows));
  } catch (error) {
    const reason = error instanceof SqlStatementTimeoutError ? ' (SQLSTATE 57014)' :
      error instanceof CommandTimeoutError ? ' (command timed out)' : '';
    throw new Error(`fixture RLS verification failed${reason}`);
  }
}

async function bodies(tsv: string, count: number, dest: string) {
  const lines = createInterface({input: createReadStream(tsv), crlfDelay: Infinity});
  const output: string[] = [];
  for await (const line of lines) {
    const raw = line.split('\t')[6];
    assert.ok(raw, 'Missing fixture body');
    output.push(raw.replace(/\\([\\nt])/g, (_, escape: string) => ({'\\': '\\', n: '\n', t: '\t'})[escape]!));
    if (output.length === count) break;
  }
  assert.equal(output.length, count, 'Missing fixture bodies');
  const json = JSON.stringify(output);
  writeFileSync(dest, json);
  return {bodyPool: output, bodyHash: hash(json)};
}

export async function prepareBodies(out: string, rows: number, restored: boolean, sendCount: number) {
  const tsv = `${out}/fixture-messages.tsv`;
  const data = generate(tsv, restored ? sendCount : rows);
  assert.equal(data.seed, full.seed, 'Generator seed mismatch');
  const body = await bodies(tsv, sendCount, `${out}/send-bodies.json`);
  save(`${out}/generator.json`, {...data, purpose: restored ? 'W1 body source' : 'base fixture plus W1 body source',
    bodyCount: sendCount, bodyHash: body.bodyHash});
  return {...body, tsv};
}

export async function freshFixture(resources: Names, rows: number, out: string, tsv: string) {
  owner(resources, `${forceSearchRls}
    ALTER ROLE fukulow_app IN DATABASE fukulow SET jit = off;
    CREATE EXTENSION pgstattuple;
    CREATE EXTENSION pg_visibility;`);
  owner(resources, fixtureSql());
  owner(resources, `UPDATE public.accounts SET password_hash = ${literal(fixturePasswordHash)}
    WHERE id = '${member(1, 1)}' AND email = '${loadEmail}';`);
  docker('cp', tsv, `${resources.server}:/tmp/messages.tsv`);
  owner(resources, copySql);
  docker('exec', resources.server, 'rm', '/tmp/messages.tsv');
  rmSync(tsv);
  // The registered W0 performs the VACUUM ANALYZE after term backfill.
  assert.ok(finishSql.endsWith('VACUUM ANALYZE;'));
  owner(resources, finishSql.slice(0, -'VACUUM ANALYZE;'.length));
  const normalized = JSON.parse(owner(resources, normalizationSql));
  assert.equal(owner(resources, positionViolations), '0', 'Fixture Message positions do not cover each Channel watermark');
  save(`${out}/normalization.json`, normalized);
  const record = await withSession(resources.client, db, false, 'Backfill owner', own =>
    withSession(resources.client, db, true, 'Backfill app', app => backfill(own, app, pinnedSource(sources.engine), rows)));
  save(`${out}/backfill.json`, record);
  assert.ok(verifiedBackfill(record, rows), 'Backfill verification mismatch');
  return {record, normalized};
}

export async function consistency(resources: Names, messages: number, stage: string) {
  return withSession(resources.client, db, false, stage, async sql => {
    const [actualMessages, termRows, deletedTermRows]: [number, number, number] = JSON.parse(await sql(`
      SELECT jsonb_build_array((SELECT count(*) FROM public.messages),
        (SELECT count(*) FROM public.message_search_terms),
        (SELECT count(*) FROM public.messages m JOIN public.message_search_terms t
          USING (organization_id) WHERE t.message_id = m.id AND m.deleted));`));
    const verification = await verifyTerms(sql, messages, termRows);
    return {actualMessages, termRows, deletedTermRows, ...verification,
      equal: verification.equal && actualMessages === messages && deletedTermRows === 0};
  });
}
export type Consistency = Awaited<ReturnType<typeof consistency>>;

export function checkBodyHash(out: string, expected: string) {
  assert.equal(hash(readFileSync(`${out}/send-bodies.json`, 'utf8')), expected, 'W1 body source hash mismatch');
}
