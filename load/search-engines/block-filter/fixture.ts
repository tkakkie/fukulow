import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildSteps } from '../../diag-621/w1-fixture/build.ts';
import { image, withPostgres } from '../../diag-621/w1-fixture/docker.ts';
import type { Fixture } from '../../diag-621/wal/wal-fixture.ts';
import { docker, sql } from '../bench.ts';
import { sqlArray } from '../d3r-diag/fixture.ts';
import { literal, org } from '../seed.ts';
import { primary } from './config.ts';

const readSql = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8')
  .replace(/@(\w+)@/g, (_, setting: keyof typeof primary) => {
    assert.equal(typeof primary[setting], 'number', `Unknown SQL parameter ${setting}`);
    return String(primary[setting]);
  });

export async function smokeFixture<T>(signal: AbortSignal, action: (fixture: Fixture) => Promise<T>) {
  return withPostgres(signal, async db => {
    for (const [, step] of buildSteps({ baseMessages: 260, churnBatches: 10, churnBatchSize: 20, ties: 90 }))
      await step(db);
    const host = await db.psql("SELECT btrim(pg_read_file('/etc/hostname'));");
    assert.match(host, /^[0-9a-f]{12}$/);
    const container = docker('inspect', '--format', '{{.Name}}', host).slice(1);
    assert.match(container, /^fukulow-621-w1-/);
    const database = 'fukulow';
    const owner = (text: string) => sql(container, database, text, 'fukulow');
    return action({ container, db: database, owner,
      psql: async (...statements) => db.psql(statements.join('\n')),
      logs: async () => docker('logs', container) });
  });
}

export async function install(fixture: Fixture) {
  await fixture.psql('BEGIN;\n' + ['schema.sql', 'seal.sql', 'search.sql'].map(readSql).join('\n') + '\nCOMMIT;');
  const role = await fixture.psql(`SET ROLE fukulow_app;
    SELECT json_build_array(current_user, rolsuper, rolbypassrls,
      (SELECT count(*) FROM pg_auth_members WHERE member = current_user::regrole))
      FROM pg_roles WHERE rolname = current_user;
    SELECT json_object_agg(relname, json_build_array(relrowsecurity, relforcerowsecurity, row_security_active(oid)))
      FROM pg_class WHERE oid IN ('public.messages'::regclass, 'public.message_search_terms'::regclass,
        'block_filter.blocks'::regclass, 'block_filter.coverage'::regclass);`);
  const [account, tables] = role.split('\n').map(line => JSON.parse(line));
  assert.deepEqual(account, ['fukulow_app', false, false, 0]);
  assert.deepEqual(tables, Object.fromEntries(['messages', 'message_search_terms', 'blocks', 'coverage']
    .map(table => [table, [true, true, true]])));
  // New psql sessions inherit this setting for the latency plans' read times.
  await fixture.psql('ALTER DATABASE fukulow SET track_io_timing = on;');
  const settings = JSON.parse(await fixture.psql(`SELECT json_object_agg(name, setting)
    FROM pg_settings WHERE name IN ('server_version_num', 'jit', 'shared_buffers', 'work_mem',
      'autovacuum', 'max_wal_size', 'track_io_timing', 'full_page_writes', 'wal_compression', 'block_size');`));
  assert.equal(settings.block_size, '8192');
  return { image, container: fixture.container, account, tables, settings };
}

export const ownerScope = (organization: string) =>
  `SET ROLE fukulow_app; SET "fukulow.organization_id" = ${literal(organization)};`;

export const seal = (organization: string, channel: string, drain: boolean) =>
  `SELECT * FROM block_filter.seal(${literal(organization)}, ${literal(channel)}, ${drain});`;

export const inlineFilters = `bool_and(pg_column_size(bits) BETWEEN octet_length(bits) + 1 AND octet_length(bits) + 4
    AND pg_column_size(b) <= current_setting('block_size')::int - 32)
  AND (SELECT attstorage = 'p' FROM pg_attribute
    WHERE attrelid = 'block_filter.blocks'::regclass AND attname = 'bits')`;

export async function verifyInlineCap(fixture: Fixture, channel: string) {
  const scope = `organization_id = ${literal(org(1))} AND channel_id = ${literal(channel)}`;
  const capBody = `SELECT string_agg('a' || chr(19968 + i), '' ORDER BY i) AS body FROM generate_series(0, 3999) i`;
  const report = JSON.parse(await fixture.psql(`BEGIN; ${ownerScope(org(1))}
    DO $$ BEGIN
      PERFORM block_filter.store(${literal(org(1))}, ${literal(channel)}, 1, 1, now(), now(),
        octet_length(body), ARRAY[body]) FROM (${capBody}) cap_body;
    END $$;
    SELECT json_build_object('filterBytes', max(octet_length(bits)), 'terms', max(distinct_terms),
      'inline', ${inlineFilters}, 'allGramsPresent', bool_and(block_filter.maybe(bits, block_filter.hashes(
        ARRAY(SELECT gram FROM (${capBody}) cap_body CROSS JOIN LATERAL block_filter.grams(body) gram)))))
    FROM block_filter.blocks b WHERE ${scope};
    ROLLBACK;`));
  assert.deepEqual(report, { filterBytes: primary.maxFilterBytes, terms: 7_999, inline: true, allGramsPresent: true });
  return report;
}

export async function scopesFrom(fixture: Fixture) {
  const ids = JSON.parse(await fixture.psql(`SELECT json_agg(c.id ORDER BY r.n)
    FROM public.repro_channels r JOIN public.channels c USING(id)
    WHERE c.organization_id = ${literal(org(1))} AND r.in_scope;`)) as string[];
  assert.equal(ids.length, 224);
  assert.equal(new Set(ids).size, 224);
  return ids;
}

export async function sealHistory(fixture: Fixture) {
  for (const o of [org(1), org(2)]) {
    const channels = JSON.parse(await fixture.psql(`SELECT json_agg(id ORDER BY id)
      FROM public.channels WHERE organization_id = ${literal(o)};`)) as string[];
    for (const channel of channels) await fixture.psql(ownerScope(o) + seal(o, channel, false));
  }
  await fixture.psql('VACUUM (ANALYZE) block_filter.blocks;', 'VACUUM (ANALYZE) block_filter.coverage;');
  const report = JSON.parse(await fixture.psql(`SELECT json_build_object(
    'blocks', count(*), 'filterBytes', sum(octet_length(bits)), 'minFilterBytes', min(octet_length(bits)),
    'maxFilterBytes', max(octet_length(bits)),
    'cappedBlocks', count(*) FILTER (WHERE distinct_terms * ${primary.bitsPerTerm} > octet_length(bits) * 8),
    'distinctFilters', count(DISTINCT md5(bits)), 'sealedMessages', sum(messages), 'inline', ${inlineFilters},
    'meanFillRatio', avg(fill), 'maxFillRatio', max(fill),
    'meanExpectedSingleGramFpr', avg(power(fill, ${primary.hashes})),
    'maxExpectedSingleGramFpr', max(power(fill, ${primary.hashes})),
    'meanCappedFillRatio', avg(fill) FILTER (WHERE distinct_terms * ${primary.bitsPerTerm} > octet_length(bits) * 8),
    'meanCappedExpectedSingleGramFpr', avg(power(fill, ${primary.hashes}))
      FILTER (WHERE distinct_terms * ${primary.bitsPerTerm} > octet_length(bits) * 8),
    'maxBodyBytes', max(body_bytes), 'relationBytes', pg_total_relation_size('block_filter.blocks')
      + pg_total_relation_size('block_filter.coverage')) FROM block_filter.blocks b
    CROSS JOIN LATERAL (SELECT bit_count(bits)::double precision / (octet_length(bits) * 8) AS fill) f;`));
  assert.ok(report.inline && report.maxBodyBytes <= primary.blockBytes && report.maxFilterBytes <= primary.maxFilterBytes);
  return report;
}

export async function growHistory(fixture: Fixture, messages: number, checkActive: () => void) {
  await fixture.psql('TRUNCATE public.message_search_terms;', 'CHECKPOINT;');
  const stride = Number(await fixture.psql('SELECT max(seq) FROM public.messages;'));
  assert.ok(Number.isSafeInteger(stride) && stride > 0);
  for (let copy = 1; copy <= 9; copy++) {
    checkActive();
    await fixture.psql(`SET session_replication_role = replica;
      INSERT INTO public.messages
        (organization_id, id, channel_id, seq, sender, client_message_id, body, created_at, version, send_digest, deleted)
      SELECT organization_id, md5('block-copy/${copy}/' || id)::uuid, channel_id,
        seq + ${stride * copy}, sender, md5('block-client/${copy}/' || id)::uuid,
        body || ' ' || chr(57344 + get_byte(tag, 0)) || chr(57600 + get_byte(tag, 1)),
        created_at - interval '120 days' * ${copy}, version + ${stride * copy}, send_digest, deleted
      FROM public.messages CROSS JOIN LATERAL (SELECT sha256(('${copy}/' || id)::bytea) AS tag) s
      WHERE seq <= ${stride};`);
  }
  assert.equal(Number(await fixture.psql('SELECT count(*) FROM public.messages;')), messages * 10);
  await fixture.psql('VACUUM (ANALYZE) public.messages;');
}

export const scopedPredicate = (organization: string, channels: string[]) =>
  `organization_id = ${literal(organization)} AND channel_id = ANY(${sqlArray(channels, 'uuid')})`;
