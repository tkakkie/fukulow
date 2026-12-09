import assert from 'node:assert/strict';
import type { ChannelEventPage } from '../../web/src/api-schema.d.ts';
import { hasInvalidEditedAt, invalidEditedAt, type Accepted, type RequestSample } from './traffic.ts';

export function checkReplay(page: ChannelEventPage, after: number, accepted: readonly Accepted[]) {
  const byVersion = new Map(accepted.map(entry => [entry.message.version, entry]));
  for (const event of page.events) {
    if (event.type !== 'message' || !('message' in event) || !event.message) continue;
    const entry = byVersion.get(event.seq);
    if (entry && event.message.edited_at !== entry.message.edited_at) throw new Error(invalidEditedAt);
  }
  assert.equal(page.has_more, false);
  assert.equal(page.events.length, accepted.length);
  for (const [i, event] of page.events.entries()) {
    assert.ok(event.type === 'message' && event.kind !== 'move' && event.kind !== 'reaction');
    assert.equal(event.seq, after + i + 1);
    const entry = byVersion.get(event.seq);
    assert.ok(entry);
    assert.equal(event.kind, entry.operation === 'send' ? 'create' : entry.operation);
    for (const field of ['id', 'history_generation', 'version', 'created_seq', 'body', 'deleted', 'sender'] as const) {
      assert.equal(event.message[field], entry.message[field]);
    }
  }
}

export function writeCheck(database: {loggedOnce: boolean; stateMatches: boolean; searchConsistent?: boolean},
  responses: readonly Pick<RequestSample, 'error'>[], editedAtMismatch: boolean) {
  const responseEditedAtMismatch = hasInvalidEditedAt(responses);
  return {...database, dbStateMatches: database.stateMatches, responseEditedAtMismatch, editedAtMismatch,
    stateMatches: database.stateMatches && !responseEditedAtMismatch && !editedAtMismatch};
}

export async function verifyWrites(sql: (query: string) => Promise<string>, org: string, channels: readonly string[],
  heads: readonly number[], accepted: readonly Accepted[]) {
  const expected = accepted.map(({key, operation, message, expected}) => ({key, op: operation, id: message.id,
    channel: expected.channel, member: expected.member, seq: message.created_seq, version: message.version,
    body: expected.body ?? '', edited_at: message.edited_at ?? null}));
  const scope = channels.map((channel, i) => ({channel, head: heads[i]}));
  const literal = (value: object) => "'" + JSON.stringify(value).replaceAll("'", "''") + "'::jsonb";
  assert.match(org, /^[a-f0-9-]{36}$/);
  return JSON.parse(await sql(`WITH expected AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset(${literal(expected)})
    AS e(key uuid, op text, id uuid, channel uuid, member uuid, seq bigint, version bigint, body text, edited_at text)
  ), scope AS (
    SELECT * FROM jsonb_to_recordset(${literal(scope)}) AS s(channel uuid, head bigint)
  ), positions AS MATERIALIZED (
    SELECT m.channel_id AS channel, m.seq AS version, m.id, m.sender AS member, m.client_message_id AS key, 'send' AS op
    FROM scope s JOIN messages m ON m.organization_id='${org}' AND m.channel_id=s.channel AND m.seq > s.head
    UNION ALL
    SELECT l.channel_id, l.event_seq, l.message_id, l.sender, l.operation_id, l.kind
    FROM scope s JOIN channel_log l ON l.organization_id='${org}' AND l.channel_id=s.channel AND l.event_seq > s.head
  ), differences AS (
    (SELECT channel, version, id, member, key, op FROM expected EXCEPT ALL SELECT * FROM positions)
    UNION ALL
    (SELECT * FROM positions EXCEPT ALL SELECT channel, version, id, member, key, op FROM expected)
  )
  SELECT json_build_object(
    'loggedOnce', NOT EXISTS (SELECT FROM differences) AND NOT EXISTS (
      SELECT 1 FROM scope s LEFT JOIN channel_message_sequences cs ON cs.organization_id='${org}' AND cs.channel_id=s.channel
      WHERE cs.seq IS DISTINCT FROM s.head + (SELECT count(*) FROM positions p WHERE p.channel=s.channel))
      AND NOT EXISTS (
        SELECT 1 FROM positions p JOIN scope s ON s.channel=p.channel
        GROUP BY p.channel, s.head HAVING count(DISTINCT version) <> count(*) OR max(version) <> s.head + count(*)),
    'stateMatches', NOT EXISTS (
      SELECT 1 FROM expected e LEFT JOIN messages m ON m.organization_id='${org}' AND m.channel_id=e.channel
        AND m.id=e.id AND m.sender=e.member AND m.seq=e.seq AND m.version=e.version
        AND m.body=e.body AND m.deleted=(e.op='delete')
        AND to_char(m.edited_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') IS NOT DISTINCT FROM e.edited_at
      WHERE m.id IS NULL));`)) as
    {loggedOnce: boolean; stateMatches: boolean};
}
