import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fixtureSize } from '../diag-621/w1-fixture/build.ts';
import type { fixtureInput } from './fixture.ts';

type Sql = (text: string) => string;
const file = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8');

const dataTables = ['accounts', 'organizations', 'users', 'channels', 'channel_members', 'messages',
  'channel_log', 'repro_channels', 'repro_phrases'];
const reproDefinitions = [
  'TABLE public repro_channels', 'TABLE public repro_phrases',
  'FUNCTION public repro_draw(bigint, integer)', 'FUNCTION public repro_body(bigint)',
  'CONSTRAINT public repro_channels repro_channels_pkey', 'CONSTRAINT public repro_phrases repro_phrases_pkey',
];

export function restoreList(toc: string) {
  const expected = [...reproDefinitions, ...dataTables.map(table => 'TABLE DATA public ' + table)];
  const rows = toc.split('\n').flatMap(line => {
    const entry = /^\d+; \d+ \d+ (.+) \S+$/.exec(line);
    return entry && expected.includes(entry[1]) ? [{line, name: entry[1]}] : [];
  });
  assert.deepEqual(rows.map(row => row.name).sort(), expected.sort(), 'W1 archive TOC mismatch');
  return rows.map(row => row.line).join('\n') + '\n';
}

export const churnId = (n: number) => '00000000-0000-4000-8000-' + (5_000_000 + n).toString(16).padStart(12, '0');

export function zones(size: ReturnType<typeof fixtureSize>) {
  // Fixed cut at 479k Messages on the full fixture, before the last 18k-Send batch.
  const middleFirst = Math.round(size.churnBatchSize * 79_000 / 18_000) + 1;
  return {middleFirst, tailFirst: 9 * size.churnBatchSize + 1, churnLast: 10 * size.churnBatchSize};
}

export function prepareData(sql: Sql, fixture: Awaited<ReturnType<typeof fixtureInput>>, record: (data: unknown) => void) {
  assert.equal(sql(`SELECT count(*) FROM messages;`), String(fixture.messages), 'W1 Message count mismatch');
  assert.deepEqual(JSON.parse(sql(`SELECT json_agg(c.id ORDER BY md5(c.id::text))
    FROM repro_channels r JOIN channels c ON c.id=r.id AND c.organization_id='${fixture.organization}'
    WHERE r.in_scope;`)), fixture.channels, 'W1 Search scope mismatch');
  const {middleFirst, tailFirst, churnLast} = zones(fixture.size);
  const variables = Object.entries({middle_first: middleFirst, tail_first: tailFirst, churn_last: churnLast})
    .map(([key, value]) => '\\set ' + key + ' ' + churnId(value)).join('\n');
  sql(variables + '\n' + file('prepare-terms.sql'));
  sql(file('prepare-history.sql'));
  sql('CREATE EXTENSION pg_visibility; VACUUM (ANALYZE);');
  const indexes: {name: string; ddl: string}[] = JSON.parse(sql(`SELECT json_agg(json_build_object('name', c.relname,
    'ddl', pg_get_indexdef(c.oid)) ORDER BY c.relname) FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
    WHERE i.indrelid='public.message_search_terms'::regclass;`));
  assert.ok(indexes.some(index => index.name === 'message_search_terms_lookup') &&
    indexes.every(index => ['message_search_terms_lookup', 'message_search_terms_maintenance'].includes(index.name)),
    'unexpected migrated term indexes');
  sql(indexes.map(index => `DROP INDEX public.${index.name};`).join('\n'));
  const load = (zone: number) => Number(sql(`\\set zone ${zone}\n${file('reload-terms.sql')}`));
  const prefix = load(1);
  sql('VACUUM (FREEZE, ANALYZE) public.message_search_terms;\nCHECKPOINT;');
  const middle = load(2);
  // Fresh heap pages are in the current checkpoint cycle, so the visibility pass need not freeze them with hint FPIs.
  sql('SET vacuum_max_eager_freeze_failure_rate=0; VACUUM (ANALYZE) public.message_search_terms;');
  const tail = load(3);
  record({prefix, middle, tail, indexes});
  assert.ok([prefix, middle, tail].every(n => Number.isSafeInteger(n) && n > 0));
  assert.equal(prefix + middle + tail, fixture.terms, 'W1 term count mismatch');
  sql(`SET maintenance_work_mem='1GB';\n${indexes.map(index => index.ddl + ';').join('\n')}
    ANALYZE public.message_search_terms;
    DROP TABLE stage_w_term_zones;
    SELECT pg_stat_reset_single_table_counters('public.message_search_terms'::regclass);`);
}
