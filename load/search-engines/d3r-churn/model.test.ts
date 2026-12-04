import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { full } from './design.ts';
import { bindEditTerms, modelSql, plannedSlot, validateModelResult } from './model.ts';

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
    assert.throws(() => bindEditTerms(`${sql}, ${placeholder}`, values), /Unexpected Edit term SQL placeholder/);
  }
  for (const index of [1, 2, 3, 4, 5]) {
    assert.throws(() => bindEditTerms(sql.replaceAll(`$${index}`, ''), values), /Missing Edit term SQL placeholder/);
  }
  assert.throws(() => bindEditTerms(sql, ['$2', 'channel', 'time', 'message', 'terms']), /Unbound Edit term SQL placeholder/);
});

test('MODEL Edit keeps the Message update and uses the product SQL verbatim apart from placeholder binding', () => {
  const product = readFileSync(new URL('../../../server/src/messages/search/edit_terms.sql', import.meta.url), 'utf8');
  const bound = product
    .replaceAll('$1', "'organization'")
    .replaceAll('$2', "(SELECT channel_id FROM public.messages WHERE organization_id = 'organization' AND id = 'message')")
    .replaceAll('$3', "(SELECT created_at::text FROM public.messages WHERE organization_id = 'organization' AND id = 'message')")
    .replaceAll('$4', "'message'")
    .replaceAll('$5', "ARRAY(SELECT t.term FROM public.messages m CROSS JOIN LATERAL public.fukulow_search_terms(m.body) AS t(term) WHERE m.organization_id = 'organization' AND m.id = 'message' AND NOT m.deleted)");
  assert.equal(modelSql(edit, "hi 'there'"), `BEGIN;
SELECT set_config('fukulow.organization_id', 'organization', true);
UPDATE public.messages SET body = CASE WHEN body = 'hi ''there''' THEN 'hi ''there''' || ' [edit model]' ELSE 'hi ''there''' END WHERE organization_id = 'organization' AND id = 'message' AND NOT deleted RETURNING id;
${bound}
COMMIT;`);
});

test('MODEL Delete SQL is byte-identical to 6699e459', () => {
  assert.equal(modelSql(remove, 'unused'), `BEGIN;
SELECT set_config('fukulow.organization_id', 'organization', true);
UPDATE public.messages SET body = '', deleted = true WHERE organization_id = 'organization' AND id = 'message' AND NOT deleted RETURNING id;
DELETE FROM public.message_search_terms WHERE organization_id = 'organization' AND message_id = 'message';

COMMIT;`);
});

test('MODEL Edit requires its selected Message and exactly one row of three nonnegative safe integers', () => {
  const updated = 'organization\nmessage';
  validateModelResult(edit, `${updated}\n8|0|11`);
  validateModelResult(edit, `${updated}\n0|0|0`);
  validateModelResult(edit, `${updated}\n9007199254740991|0|0`);
  for (const output of ['organization\n8|3|11', 'organization\nother\n8|3|11', 'other\nmessage\n8|3|11']) {
    assert.throws(() => validateModelResult(edit, output), /did not update its selected Message/);
  }
  for (const counts of ['', '\n3', '\n3|2', '\n3|2|', '\n3|2|-1', '\n3|2|0.5', '\n3|2|NaN', '\n3| 2|1',
    '\n3|2|9007199254740992', '\n3|2|1|0', '\n3|2|1\n3|2|1', '\n3\n2\n1', '\n3|2|1\n']) {
    assert.throws(() => validateModelResult(edit, `${updated}${counts}`), /Missing or malformed MODEL Edit term row counts/);
  }
});

test('MODEL Delete still requires only its selected Message', () => {
  validateModelResult(remove, 'organization\nmessage');
  assert.throws(() => validateModelResult(remove, 'organization\nmessage\n0|0|0'), /did not update its selected Message/);
});
