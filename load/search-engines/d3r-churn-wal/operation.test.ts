import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelSql, mutate } from './operation.ts';
import { verboseWal } from './vacuum.ts';

const target = {organization: 'organization', message: 'message'};

test('per-operation term counts use the original SQL command tags', async () => {
  const edit = {...target, kind: 'Edit'} as const;
  const remove = {...target, kind: 'Delete'} as const;
  const sql = modelSql(edit, "hi 'there'");
  assert.match(sql, /DELETE FROM public.message_search_terms WHERE[^;]+;\n\\echo :ROW_COUNT/);
  assert.match(sql, /INSERT INTO public.message_search_terms[\s\S]+WHERE[^;]+;\n\\echo :ROW_COUNT\nCOMMIT;/);
  assert.doesNotMatch(modelSql(remove, ''), /INSERT/);
  assert.deepEqual(await mutate(async () => 'organization\nmessage\n8\n11', edit, 'body'),
    {termRowsDeleted: 8, termRowsInserted: 11});
  assert.deepEqual(await mutate(async () => 'organization\nmessage\n3', remove, 'body'),
    {termRowsDeleted: 3, termRowsInserted: 0});
  await assert.rejects(mutate(async () => 'organization\nmessage\n3', edit, 'body'), /Missing MODEL term row counts/);
});

test('manual VACUUM WAL totals include each relation summary', () => {
  const verbose = 'INFO:  vacuuming fukulow.public.message_search_terms\n' +
    'WAL usage: 42 records, 5 full page images, 13092 bytes, 2 buffers full\n' +
    'WAL usage: 8 records, 1 full page images, 560 bytes, 0 buffers full';
  assert.deepEqual(verboseWal(verbose), {wal_records: 50, wal_fpi: 6, wal_bytes: 13_652, wal_buffers_full: 2});
  assert.equal(verboseWal(''), null);
  assert.equal(verboseWal(verbose + '\nWAL usage: incomplete'), null);
});
