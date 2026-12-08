import assert from 'node:assert/strict';
import { test } from 'node:test';
import { full } from './design.ts';
import { validateModelResult } from './model.ts';
import { plannedSlot } from './model-schedule.ts';
import { bindEditTerms, editTermsPath, modelSql } from './model-sql.ts';
import { pinnedSource } from './product.ts';

const target = {organization: 'organization', message: 'message'};
const edit = {...target, kind: 'Edit'} as const;
const remove = {...target, kind: 'Delete'} as const;

test('the full MODEL registers 16 sessions and spreads 177,000 targets over the 50/s hour', () => {
  assert.equal(full.modelSessions, 16);
  assert.equal(full.rate, 50);
  assert.equal(full.modelSeconds, 3600);
  const population = full.rows + full.rate * full.sendSeconds;
  const targets = Math.floor(population * full.editPercent / 100) + Math.floor(population * full.deletePercent / 100);
  assert.equal(targets, 177_000);
  assert.equal(plannedSlot(0, targets), 0);
  assert.equal(plannedSlot(targets / 2, targets), 90_000);
  assert.equal(plannedSlot(targets - 1, targets), 179_998);
});

test('Edit term SQL binding requires every placeholder and rejects unexpected or unbound parameters', () => {
  const values = ['org', 'channel', 'time', 'message', 'terms'] as const;
  const sql = '$1, $2, $3::text, $4, $5::text[], $1';
  assert.equal(bindEditTerms(sql, values), 'org, channel, time::text, message, terms::text[], org');
  for (const placeholder of ['$0', '$6', '$10', '$01']) {
    assert.throws(() => bindEditTerms(`${sql}, ${placeholder}`, values), /Unexpected MODEL SQL placeholder/);
  }
  for (const index of [1, 2, 3, 4, 5]) {
    assert.throws(() => bindEditTerms(sql.replaceAll(`$${index}`, ''), values), /Missing MODEL SQL placeholder/);
  }
  assert.throws(() => bindEditTerms(sql, ['$2', 'channel', 'time', 'message', 'terms']), /Unbound MODEL SQL placeholder/);
});

test('MODEL Edit keeps the Message update and uses the product SQL verbatim apart from placeholder binding', () => {
  const bound = bindEditTerms(pinnedSource(editTermsPath), [
    "'organization'", ":'model_channel'::uuid", ":'model_created_at'", "'message'", ":'model_old_terms'", ":'model_new_terms'",
  ]);
  const sql = modelSql(edit, "hi 'there'");
  assert.ok(sql.includes(`${bound.replace(/;\s*$/, '')}\n\\gset edit_\n`),
    'psql must execute the Edit term SQL only once, through gset');
  assert.match(sql, /fukulow_search_terms\(body\).*AS old_terms.*AS new_terms/);
  assert.match(sql, /NOT deleted FOR UPDATE/);
  assert.match(sql, /UPDATE messages SET body=:'model_new_body', edited_at=clock_timestamp\(\), version=/);
  assert.match(sql, /ROLLBACK;/);
});

test('MODEL Delete uses the pinned tombstone trigger and full lookup key', () => {
  const sql = modelSql(remove, 'unused');
  assert.match(sql, /UPDATE messages SET deleted=true, version=/);
  assert.match(sql, /AND NOT deleted AND version=:'model_version'::bigint RETURNING id/);
  assert.match(sql, /SET LOCAL enable_seqscan = off/);
  assert.match(sql, /DELETE FROM message_search_terms WHERE organization_id='organization' AND channel_id=:'model_channel'::uuid/);
  assert.match(sql, /AND created_at=:'model_created_at'::text::timestamptz AND message_id='message'/);
  assert.match(sql, /term=ANY\(ARRAY\(SELECT unnest\(:'model_old_terms'::text\[\]\)\)\)/);
});

test('MODEL Edit requires its selected Message and exactly one row of four nonnegative safe integers', () => {
  const updated = 'organization\nmessage';
  validateModelResult(edit, `${updated}\n8|0|11|8`);
  validateModelResult(edit, `${updated}\n0|0|0|0`);
  validateModelResult(edit, `${updated}\n9007199254740991|0|0|9007199254740991`);
  for (const output of ['organization\n8|3|11', 'organization\nother\n8|3|11', 'other\nmessage\n8|3|11']) {
    assert.throws(() => validateModelResult(edit, output), /did not update its selected Message/);
  }
  assert.throws(() => validateModelResult(edit, `${updated}\n8|0|11|9`), /product expectation/);
  for (const counts of ['', '\n3', '\n3|2', '\n3|2|', '\n3|2|-1', '\n3|2|0.5', '\n3|2|NaN', '\n3| 2|1',
    '\n3|2|9007199254740992', '\n3|2|1|3|0', '\n3|2|1\n3|2|1', '\n3\n2\n1', '\n3|2|1\n']) {
    assert.throws(() => validateModelResult(edit, `${updated}${counts}`), /Missing or malformed MODEL Edit term row counts/);
  }
});

test('MODEL Delete still requires only its selected Message', () => {
  validateModelResult(remove, 'organization\nmessage');
  assert.throws(() => validateModelResult(remove, 'organization\nmessage\n0|0|0'), /did not update its selected Message/);
});
