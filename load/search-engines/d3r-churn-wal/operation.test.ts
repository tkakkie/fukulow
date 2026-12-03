import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { bindEditTerms, modelSql, mutate } from './operation.ts';
import { verboseWal } from './vacuum.ts';

const target = {organization: 'organization', message: 'message'};
const edit = {...target, kind: 'Edit'} as const;
const remove = {...target, kind: 'Delete'} as const;

test('Edit SQL binding requires all five placeholders and rejects other or unbound parameters', () => {
  const values = ['org', 'channel', 'time', 'message', 'terms'] as const;
  const sql = '$1, $2, $3::text, $4, $5::text[], $1';
  assert.equal(bindEditTerms(sql, values), 'org, channel, time::text, message, terms::text[], org');
  for (const placeholder of ['$0', '$6', '$10', '$01']) {
    assert.throws(() => bindEditTerms(`${sql}, ${placeholder}`, values), /Unexpected Edit term SQL placeholder/);
  }
  for (const index of [1, 2, 3, 4, 5]) {
    assert.throws(() => bindEditTerms(sql.replaceAll(`$${index}`, ''), values), /Missing Edit term SQL placeholder/);
  }
  assert.throws(() => bindEditTerms(sql, ['$2', 'channel', 'time', 'message', 'terms']), /Unbound Edit term SQL placeholder/);
});

test('generated Edit keeps the Message update and uses the product file with only its parameters replaced', () => {
  const product = readFileSync(new URL('../../../server/src/messages/search/edit_terms.sql', import.meta.url), 'utf8');
  const editTerms = product
    .replaceAll('$1', "'organization'")
    .replaceAll('$2', "(SELECT channel_id FROM public.messages WHERE organization_id = 'organization' AND id = 'message')")
    .replaceAll('$3', "(SELECT created_at::text FROM public.messages WHERE organization_id = 'organization' AND id = 'message')")
    .replaceAll('$4', "'message'")
    .replaceAll('$5', "ARRAY(SELECT t.term FROM public.messages m CROSS JOIN LATERAL public.fukulow_search_terms(m.body) AS t(term) WHERE m.organization_id = 'organization' AND m.id = 'message' AND NOT m.deleted)");
  assert.equal(modelSql(edit, "hi 'there'"), `BEGIN;
SELECT set_config('fukulow.organization_id', 'organization', true);
UPDATE public.messages SET body = CASE WHEN body = 'hi ''there''' THEN 'hi ''there''' || ' [edit model]' ELSE 'hi ''there''' END WHERE organization_id = 'organization' AND id = 'message' AND NOT deleted RETURNING id;
${editTerms}
COMMIT;`);
});

test('generated Delete is byte-identical to the original diagnostic SQL', () => {
  assert.equal(modelSql(remove, 'unused'), `BEGIN;
SELECT set_config('fukulow.organization_id', 'organization', true);
UPDATE public.messages SET body = '', deleted = true WHERE organization_id = 'organization' AND id = 'message' AND NOT deleted RETURNING id;
DELETE FROM public.message_search_terms WHERE organization_id = 'organization' AND message_id = 'message';
\\echo :ROW_COUNT

COMMIT;`);
});

test('per-operation term counts use the original SQL command tags', async () => {
  assert.deepEqual(await mutate(async () => 'organization\nmessage\n3', remove, 'body'),
    {termRowsDeleted: 3, termRowsInserted: 0, termRowsUnchanged: 0});
  for (const output of ['organization\nmessage', 'organization\nmessage\n3|0|0', 'organization\nmessage\n3\n0']) {
    await assert.rejects(mutate(async () => output, remove, ''), /Missing or malformed MODEL term row counts/);
  }
});

test('Edit counts require a single row of three nonnegative safe integers', async () => {
  assert.deepEqual(await mutate(async () => 'organization\nmessage\n8|0|11', edit, 'body'),
    {termRowsDeleted: 8, termRowsInserted: 0, termRowsUnchanged: 11});
  await assert.rejects(mutate(async () => 'organization\n8|3|11', edit, ''), /did not update its selected Message/);
  for (const counts of ['', '\n3', '\n3|2', '\n3|2|', '\n3|2|-1', '\n3|2|0.5', '\n3|2|NaN', '\n3| 2|1',
    '\n3|2|9007199254740992', '\n3|2|1|0', '\n3|2|1\n3|2|1', '\n3\n2\n1']) {
    await assert.rejects(mutate(async () => `organization\nmessage${counts}`, edit, ''), /Missing or malformed MODEL term row counts/);
  }
});

test('manual VACUUM WAL totals include each relation summary', () => {
  const verbose = 'INFO:  vacuuming fukulow.public.message_search_terms\n' +
    'WAL usage: 42 records, 5 full page images, 13092 bytes, 2 buffers full\n' +
    'WAL usage: 8 records, 1 full page images, 560 bytes, 0 buffers full';
  assert.deepEqual(verboseWal(verbose), {wal_records: 50, wal_fpi: 6, wal_bytes: 13_652, wal_buffers_full: 2});
  assert.equal(verboseWal(''), null);
  assert.equal(verboseWal(verbose + '\nWAL usage: incomplete'), null);
});
