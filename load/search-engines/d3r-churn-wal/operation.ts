import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Sql } from '../d3r/engine.ts';
import { literal } from '../seed.ts';
import type { Target } from './targets.ts';

export const editTermsPath = 'server/src/messages/search/edit_terms.sql';
const editTermsSql = readFileSync(new URL(`../../../${editTermsPath}`, import.meta.url), 'utf8');

export function bindEditTerms(sql: string, values: readonly [string, string, string, string, string]) {
  const seen = new Set<string>();
  const bound = sql.replace(/\$\d+/g, placeholder => {
    assert.match(placeholder, /^\$[1-5]$/, `Unexpected Edit term SQL placeholder ${placeholder}`);
    seen.add(placeholder);
    return values[Number(placeholder.slice(1)) - 1];
  });
  assert.equal(seen.size, values.length, 'Missing Edit term SQL placeholder');
  assert.doesNotMatch(bound, /\$\d+/, 'Unbound Edit term SQL placeholder');
  return bound;
}

export function modelSql(target: Target, body: string) {
  const edit = target.kind === 'Edit';
  const value = literal(body);
  const org = literal(target.organization);
  const message = literal(target.message);
  const key = `organization_id = ${org} AND id = ${message}`;
  const termSql = edit ? bindEditTerms(editTermsSql, [
    org,
    `(SELECT channel_id FROM public.messages WHERE ${key})`,
    `(SELECT created_at::text FROM public.messages WHERE ${key})`,
    message,
    `ARRAY(SELECT t.term FROM public.messages m CROSS JOIN LATERAL public.fukulow_search_terms(m.body) AS t(term) WHERE m.organization_id = ${org} AND m.id = ${message} AND NOT m.deleted)`,
  ]) : `DELETE FROM public.message_search_terms WHERE organization_id = ${org} AND message_id = ${message};
\\echo :ROW_COUNT
`;
  return `BEGIN;
SELECT set_config('fukulow.organization_id', ${org}, true);
UPDATE public.messages SET ${edit
    ? `body = CASE WHEN body = ${value} THEN ${value} || ' [edit model]' ELSE ${value} END`
    : "body = '', deleted = true"} WHERE ${key} AND NOT deleted RETURNING id;
${termSql}
COMMIT;`;
}

export async function mutate(sql: Sql, target: Target, body: string) {
  const [organization, message, counts, ...rest] = (await sql(modelSql(target, body))).split('\n');
  assert.ok(organization === target.organization && message === target.message, 'MODEL did not update its selected Message');
  const fields = counts?.split('|') ?? [];
  const validCount = (value: string) => /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
  assert.ok(rest.length === 0 && fields.length === (target.kind === 'Edit' ? 3 : 1) && fields.every(validCount),
    'Missing or malformed MODEL term row counts');
  const [termRowsDeleted, termRowsInserted = 0, termRowsUnchanged = 0] = fields.map(Number);
  return {termRowsDeleted, termRowsInserted, termRowsUnchanged};
}
