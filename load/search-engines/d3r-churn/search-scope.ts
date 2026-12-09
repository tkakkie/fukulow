import assert from 'node:assert/strict';
import { workload } from '../../search-m1-report.ts';
import { hash } from '../manifest.ts';
import { begin, scopeContext, scopeSql, searchTimeout } from './product-search.ts';
import { channel, org } from '../seed.ts';

const actor = [1, 2] as const;
const sendChannelCount = workload('many', true).channels;
const baseChannels = Array.from({length: 40}, (_, i) => i)
  .filter(i => i % 2 === 0 || i % 5 === 0).map(i => channel(actor[0], i));
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export const searchScopeSql = `${begin}
${scopeContext(actor[0])}
${searchTimeout}
SELECT json_build_array(scopes, current_member) FROM (${scopeSql([...actor])}) scope;
COMMIT;`;

// Match public Channel creation's INSERT and defaults, without adding Members or watermarks.
const provisionSql = `BEGIN;
${scopeContext(actor[0])}
WITH created AS (
  INSERT INTO public.channels (organization_id, id, name, visibility)
  SELECT '${org(actor[0])}', gen_random_uuid(), 'load-churn-' || n, 'public'
  FROM generate_series(1, ${sendChannelCount}) n
  RETURNING id, name
)
SELECT json_agg(id ORDER BY name) FROM created;
COMMIT;`;

type Sql = (text: string) => string;
function validIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(id => typeof id === 'string' && uuid.test(id)) &&
    new Set(value).size === value.length;
}

function scopeIdentity(ids: string[]) {
  return {channelCount: ids.length, sha256: hash(JSON.stringify([...ids].sort()))};
}
export type ScopeIdentity = ReturnType<typeof scopeIdentity>;

export function checkSearchScope(sql: Sql, stage: string, expected: string[],
  record: (scope: ScopeIdentity) => void) {
  // psql also emits the single row returned by set_config before the scope row.
  const result = readLastRow(sql, searchScopeSql, stage);
  assert.ok(Array.isArray(result) && validIds(result[0]), `${stage} setup failure: malformed Search scope`);
  const actual = scopeIdentity(result[0]);
  record(actual);
  assert.ok(result[1] === true && actual.sha256 === scopeIdentity(expected).sha256,
    `${stage} setup failure: Search scope differs (expected ${expected.length} Channels, observed ${actual.channelCount})`);
}

function readLastRow(sql: Sql, statement: string, stage: string): unknown {
  try {
    return JSON.parse(sql(statement).split('\n').at(-1) ?? '');
  } catch (error) {
    throw new Error(`${stage} setup failure: ${error instanceof SyntaxError ? 'malformed SQL result' : String(error)}`, {cause: error});
  }
}

export function provisionSendChannels(sql: Sql, record: (scope: ScopeIdentity) => void) {
  checkSearchScope(sql, 'Base fixture', baseChannels, record);
  const sendIds = readLastRow(sql, provisionSql, 'W0 Channel provisioning');
  assert.ok(validIds(sendIds) && sendIds.length === sendChannelCount &&
    sendIds.every(id => !baseChannels.includes(id)), 'W0 setup failure: invalid provisioned Send Channels');
  return {sendIds, expected: [...baseChannels, ...sendIds]};
}
