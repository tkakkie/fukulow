import assert from 'node:assert/strict';
import type { Sql } from '../d3r/engine.ts';
import { literal } from '../seed.ts';
import type { Target } from './targets.ts';

// modelSql is private in the frozen harness. The psql commands read command tags without changing its SQL.
export function modelSql(target: Target, body: string) {
  const edit = target.kind === 'Edit';
  const value = literal(body);
  const org = literal(target.organization);
  const key = `organization_id = ${org} AND id = ${literal(target.message)}`;
  return `BEGIN;
SELECT set_config('fukulow.organization_id', ${org}, true);
UPDATE public.messages SET ${edit
    ? `body = CASE WHEN body = ${value} THEN ${value} || ' [edit model]' ELSE ${value} END`
    : "body = '', deleted = true"} WHERE ${key} AND NOT deleted RETURNING id;
DELETE FROM public.message_search_terms WHERE organization_id = ${org} AND message_id = ${literal(target.message)};
\\echo :ROW_COUNT
${edit ? `INSERT INTO public.message_search_terms (organization_id, channel_id, term, created_at, message_id)
SELECT m.organization_id, m.channel_id, t.term, m.created_at, m.id
FROM public.messages m CROSS JOIN LATERAL public.fukulow_search_terms(m.body) AS t(term)
WHERE ${key} AND NOT m.deleted;
\\echo :ROW_COUNT` : ''}
COMMIT;`;
}

export async function mutate(sql: Sql, target: Target, body: string) {
  const [organization, message, deleted, inserted, ...rest] = (await sql(modelSql(target, body))).split('\n');
  assert.ok(organization === target.organization && message === target.message, 'MODEL did not update its selected Message');
  const validCount = (value: string) => /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
  assert.ok(validCount(deleted) && (target.kind === 'Edit' ? validCount(inserted) : inserted === undefined) &&
    rest.length === 0, 'Missing MODEL term row counts');
  return {termRowsDeleted: Number(deleted), termRowsInserted: inserted === undefined ? 0 : Number(inserted)};
}
