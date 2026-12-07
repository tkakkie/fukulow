import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { buildSteps } from '../../diag-621/w1-fixture/build.ts';
import { image, withPostgres } from '../../diag-621/w1-fixture/docker.ts';
import type { Fixture } from '../../diag-621/wal/wal-fixture.ts';
import { sqlArray } from '../d3r-diag/fixture.ts';
import { literal, org } from '../seed.ts';
import { primary } from './config.ts';

const readSql = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8')
  .replace(/@(\w+)@/g, (_, setting: keyof typeof primary) => {
    assert.equal(typeof primary[setting], 'number', `Unknown SQL parameter ${setting}`);
    return String(primary[setting]);
  });

export async function withSmokeDump<T>(out: string, signal: AbortSignal, action: (dump: { path: string }) => Promise<T>) {
  const path = join(await realpath(out), 'smoke.dump');
  let dumping = false;
  try {
    await withPostgres(signal, async db => {
      for (const [, step] of buildSteps({ baseMessages: 260, churnBatches: 10, churnBatchSize: 20, ties: 90 }))
        await step(db);
      dumping = true;
      await db.dump(path);
    });
    return await action({ path });
  } finally {
    if (dumping) await rm(path, { force: true });
  }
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
  // The disposable database keeps timing enabled across sessions and restarts.
  const database = '"' + fixture.db.replaceAll('"', '""') + '"';
  await fixture.psql(`ALTER DATABASE ${database} SET track_io_timing = on;`);
  const settings = JSON.parse(await fixture.psql(`SELECT json_object_agg(name, setting)
    FROM pg_settings WHERE name IN ('server_version_num', 'jit', 'shared_buffers', 'work_mem',
      'autovacuum', 'max_wal_size', 'track_io_timing', 'full_page_writes', 'wal_compression', 'block_size');`));
  assert.equal(settings.block_size, '8192');
  assert.equal(settings.track_io_timing, 'on');
  return { image, container: fixture.container, database: fixture.db, account, tables, settings };
}

export const ownerScope = (organization: string) =>
  `SET ROLE fukulow_app; SET "fukulow.organization_id" = ${literal(organization)};`;

export const seal = (organization: string, channel: string, drain: boolean, through?: number) =>
  `SELECT * FROM block_filter.seal(${literal(organization)}, ${literal(channel)}, ${drain}${through === undefined ? '' : ', ' + through});`;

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

export async function verifyStoredTerms(fixture: Fixture, channel: string) {
  await fixture.psql(`BEGIN; ${ownerScope(org(1))}
    DO $$
    DECLARE
      bodies text[] := ARRAY(SELECT md5('block-filter-bit-test/' || i) FROM generate_series(1, 8) i);
      saved bytea;
    BEGIN
      PERFORM block_filter.store('${org(1)}', '${channel}', 1, 8, now(), now(), 256, bodies);
      SELECT bits INTO STRICT saved FROM block_filter.blocks
      WHERE organization_id = '${org(1)}' AND channel_id = '${channel}' AND lo_seq = 1;
      IF EXISTS (
        SELECT FROM unnest(bodies) body
        CROSS JOIN LATERAL block_filter.grams(public.fukulow_search_normalize(body)) term
        WHERE block_filter.maybe(saved, block_filter.hashes(ARRAY[term])) IS DISTINCT FROM true
      ) THEN RAISE EXCEPTION 'Stored filter rejected an inserted term'; END IF;
    END $$;
    ROLLBACK;`);
}

export async function scopesFrom(fixture: Fixture) {
  const ids = JSON.parse(await fixture.psql(`SELECT json_agg(c.id ORDER BY r.n)
    FROM public.repro_channels r JOIN public.channels c USING(id)
    WHERE c.organization_id = ${literal(org(1))} AND r.in_scope;`)) as string[];
  assert.equal(ids.length, 224);
  assert.equal(new Set(ids).size, 224);
  return ids;
}

export async function sealHistory(fixture: Fixture, olderThrough?: number) {
  for (const o of [org(1), org(2)]) {
    const channels = JSON.parse(await fixture.psql(`SELECT json_agg(id ORDER BY id)
      FROM public.channels WHERE organization_id = ${literal(o)};`)) as string[];
    for (const channel of channels) {
      const older = olderThrough === undefined ? '' : seal(o, channel, true, olderThrough);
      await fixture.psql(ownerScope(o) + older + seal(o, channel, false));
    }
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

export const scopedPredicate = (organization: string, channels: string[]) =>
  `organization_id = ${literal(organization)} AND channel_id = ANY(${sqlArray(channels, 'uuid')})`;
