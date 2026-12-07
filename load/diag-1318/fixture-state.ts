import assert from 'node:assert/strict';
import { anchorFingerprints, lookupDefinition, termProfile, type SearchEvidence } from './comparability.ts';
import { sendChannels, uuid } from './fixture.ts';

type Sql = (query: string) => string;

export function searchChannels(sql: Sql, organization: string): string[] {
  assert.match(organization, uuid);
  return JSON.parse(sql(`SELECT json_agg(c.id ORDER BY md5(c.id::text))
    FROM repro_channels r JOIN channels c ON c.id=r.id AND c.organization_id='${organization}'
    WHERE r.in_scope;`));
}

const tables = [
  ['messages', 'organization_id, id'], ['channels', 'organization_id, id'],
  ['users', 'organization_id, id'], ['channel_members', 'organization_id, channel_id, member_id'],
  ['channel_log', 'organization_id, channel_id, event_seq'], ['repro_channels', 'n'],
  ['channel_read_positions', 'organization_id, channel_id, member_id'],
  ['topic_read_positions', 'organization_id, channel_id, member_id, topic_id'],
];

export function startingState(sql: Sql, organization: string) {
  const channels = sendChannels(sql, organization);
  assert.equal(sql(`SELECT NOT EXISTS (
    SELECT FROM organizations o CROSS JOIN LATERAL message_counts_check(o.organization_id)
  );`), 't', 'restored W1 Unread totals mismatch');
  // Include the other-Organization rows that share the Search indexes.
  // Messages is the largest hashed table (580,091 W1 rows); Search terms use separate evidence.
  const fingerprint = sql(`SELECT md5(concat_ws(':', ${tables.map(([table, keys]) =>
    `(SELECT md5(COALESCE(string_agg(md5(to_jsonb(row)::text), '' ORDER BY ${keys}), '')) FROM ${table} row)`
  ).join(',\n')}));`);
  return {channels, fingerprint};
}

export function tailProfile(sql: Sql, visible: number) {
  return termProfile(sql, `SELECT message_id, term FROM message_search_terms WHERE ctid >= '(${visible},0)'::tid`);
}

export function verifyRestoredSearch(sql: Sql, organization: string, revision: string, visible: number, evidence: SearchEvidence) {
  assert.equal(lookupDefinition(sql), evidence.index, 'restored W1 Search lookup differs');
  if (Object.keys(evidence.anchors).length) {
    assert.deepEqual(anchorFingerprints(sql, {organization, channels: searchChannels(sql, organization)}, revision),
      evidence.anchors, 'restored W1 Search anchors differ');
  }
  assert.deepEqual(tailProfile(sql, visible), evidence.tail, 'restored W1 Search tail differs');
}
