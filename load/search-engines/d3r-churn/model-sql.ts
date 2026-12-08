import assert from 'node:assert/strict';
import { literal } from '../seed.ts';
import type { ModelKind } from './model-timing.ts';
import { pinnedSource } from './product.ts';

export type Target = {kind: ModelKind; organization: string; message: string};
export const editTermsPath = 'server/src/messages/search/edit_terms.sql';
const editStorage = 'server/src/messages/edit/storage.rs';
const deleteStorage = 'server/src/messages/delete/storage.rs';
const deleteTerms = 'server/src/messages/search/delete_terms.rs';
export const modelSources = [editTermsPath, editStorage, deleteStorage, deleteTerms,
  'server/src/messages/edit.rs', 'server/src/messages/delete.rs'];

function statement(path: string, pattern: RegExp) {
  const sql = pinnedSource(path).match(pattern)?.[1];
  assert.ok(sql, `MODEL SQL missing from pinned ${path}`);
  return sql.replace(/\\\n\s*/g, ' ');
}

// \gset terminates the statement and captures its counts. A semicolon would run it twice.
const editTermsSql = pinnedSource(editTermsPath).replace(/;\s*$/, '');
const editMessageSql = statement(editStorage, /const UPDATE_SQL: &str =\s*"([^"]+)"/);
const deleteMessageSql = statement(deleteStorage, /"(UPDATE messages SET deleted=true[^"]+?) RETURNING \{\},/);
const deleteTermsSql = statement(deleteTerms, /const SQL: &str =\s*"([^"]+)"/);
const deleteIndexPlan = statement(deleteTerms, /const INDEX_PLAN_SQL: &str =\s*"([^"]+)"/);

export function bindEditTerms(sql: string, values: readonly string[]) {
  const seen = new Set<number>();
  const bound = sql.replace(/\$\d+/g, placeholder => {
    const index = Number(placeholder.slice(1));
    assert.ok(placeholder === `$${index}` && index > 0 && index <= values.length,
      `Unexpected MODEL SQL placeholder ${placeholder}`);
    seen.add(index);
    return values[index - 1];
  });
  assert.equal(seen.size, values.length, 'Missing MODEL SQL placeholder');
  assert.doesNotMatch(bound, /\$\d+/, 'Unbound MODEL SQL placeholder');
  return bound;
}

const terms = (expression: string) => `ARRAY(SELECT term FROM public.fukulow_search_terms(${expression}) AS t(term))`;

export function modelSql(target: Target, body: string) {
  const edit = target.kind === 'Edit';
  const value = literal(body);
  const org = literal(target.organization);
  const message = literal(target.message);
  const channel = ":'model_channel'::uuid";
  const expectedVersion = ":'model_version'::bigint";
  const nextVersion = `(${expectedVersion} + 1)`;
  const oldTerms = ":'model_old_terms'";
  const newBody = `CASE WHEN body = ${value} THEN ${value} || ' [edit model]' ELSE ${value} END`;
  const newValues = edit ? `, ${newBody} AS new_body, ${terms(newBody)} AS new_terms` : '';
  const messageSql = edit
    ? bindEditTerms(editMessageSql, [org, channel, message, ":'model_new_body'", nextVersion, expectedVersion])
    : bindEditTerms(deleteMessageSql, [org, channel, message, nextVersion, expectedVersion]);
  const keys = [org, channel, ":'model_created_at'", message, oldTerms];
  const termSql = edit ? `${bindEditTerms(editTermsSql, [...keys, ":'model_new_terms'"])}
\\gset edit_
SELECT :'edit_deleted', :'edit_inserted', :'edit_unchanged', :'edit_expected_deleted';
SELECT :'edit_deleted' = :'edit_expected_deleted' AS ok \\gset
\\if :ok
COMMIT;
\\else
ROLLBACK;
\\endif` : `SELECT cardinality(${oldTerms}::text[]) > 0 AS has_terms \\gset
\\if :has_terms
${deleteIndexPlan};
${bindEditTerms(deleteTermsSql, keys)};
\\endif
COMMIT;`;

  // Lock the unique planned row and bind its pre-mutation keys/terms. The MODEL
  // advances its version locally because it does not allocate Channel events.
  return `BEGIN;
SELECT set_config('fukulow.organization_id', ${org}, true);
SELECT channel_id AS channel, version, created_at::text AS created_at, ${terms('body')} AS old_terms${newValues}
FROM public.messages WHERE organization_id = ${org} AND id = ${message} AND NOT deleted FOR UPDATE
\\gset model_
${messageSql} RETURNING id;
${termSql}`;
}
