import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import type { MessageStateEvent } from '../../web/src/api-schema.d.ts';
import { checkReplay, verifyWrites } from './correctness.ts';
import { deliveryLatencies } from './impact.ts';
import { invalidEditedAt, type Accepted } from './traffic.ts';

const uuid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const [org, channel, member, generation] = [1, 2, 3, 4].map(uuid);
const timestamp = '2026-12-08T03:04:05.123456Z';
const different = '2026-12-08T03:04:05.123457Z';
const accepted: Accepted[] = (['send', 'edit', 'delete'] as const).map((operation, i) => {
  const body = operation === 'delete' ? undefined : `body ${operation}`;
  return {operation, key: uuid(10 + i), expected: {operation, body, channel, member, generation},
    message: {id: uuid(20 + i), body, deleted: operation === 'delete', created_seq: [3, 1, 2][i], version: 3 + i,
      history_generation: generation, channel_id: channel, sender: member, client_message_id: uuid(10 + i),
      created_at: timestamp, topic_id: null, reply_to: null, reply_root_id: null,
      ...(operation === 'edit' ? {edited_at: timestamp} : {})}};
});
const events: MessageStateEvent[] = accepted.map(({operation, message}) => ({type: 'message',
  kind: operation === 'send' ? 'create' : operation, seq: message.version, message}));
const invalidTimestamps = [[timestamp, null], [different, undefined, null], [timestamp, null]] as const;

test('replay agrees with the response at each position, including edited_at omission', () => {
  const page = {events, history_generation: generation, has_more: false};
  assert.doesNotThrow(() => checkReplay(page, 2, accepted));
  for (const [i, values] of invalidTimestamps.entries()) {
    for (const edited_at of values) {
      const changed = events.map((event, j) => i === j ?
        {...event, message: {...event.message, edited_at: edited_at as string | undefined}} : event);
      assert.throws(() => checkReplay({...page, events: changed}, 2, accepted), {message: invalidEditedAt});
    }
  }
});

test('live delivery checks edited_at on Send, Edit and Delete while timing only Send', () => {
  const result: Parameters<typeof deliveryLatencies>[1] = {zero: 0,
    accepted: accepted.map(entry => ({entry, slot: {channel: 0, member: 0, atMs: 0, measured: true,
      operation: entry.operation}})),
    requests: [{operation: 'send', scheduledMs: 0, startedMs: 1, completedMs: 2, status: 201, error: null}]};
  const receipts = events.map(({seq, kind, message}) => ({id: message.id, seq, kind, atMs: 3, editedAt: message.edited_at}));
  const verify = (batch: typeof receipts) => deliveryLatencies([{member: 1, channel: 0, receipts: batch}], result);
  assert.deepEqual(verify(receipts), {deliveryMs: [2], watcherError: false, editedAtMismatch: false});
  for (const [i, values] of invalidTimestamps.entries()) {
    for (const editedAt of values) {
      const changed = receipts.map((receipt, j) => i === j ? {...receipt, editedAt: editedAt as string | undefined} : receipt);
      assert.deepEqual(verify(changed), {deliveryMs: [2], watcherError: true, editedAtMismatch: true});
    }
  }
});

const postgres = process.env.EDIT_DELETE_287_TEST_POSTGRES_CONTAINER;

test('PostgreSQL verification detects edited_at drift for each operation', {skip: !postgres}, async () => {
  const setup = `
    SET TIME ZONE 'Asia/Tokyo';
    CREATE TEMP TABLE messages (organization_id uuid, channel_id uuid, id uuid, sender uuid, client_message_id uuid,
      seq bigint, version bigint, body text, deleted boolean, edited_at timestamptz);
    CREATE TEMP TABLE channel_log (organization_id uuid, channel_id uuid, event_seq bigint, message_id uuid,
      sender uuid, operation_id uuid, kind text);
    CREATE TEMP TABLE channel_message_sequences (organization_id uuid, channel_id uuid, seq bigint);
    INSERT INTO channel_message_sequences VALUES ('${org}', '${channel}', 5);
    INSERT INTO messages VALUES
      ('${org}', '${channel}', '${uuid(20)}', '${member}', '${uuid(10)}', 3, 3, 'body send', false, NULL),
      ('${org}', '${channel}', '${uuid(21)}', '${member}', '${uuid(8)}', 1, 4, 'body edit', false, '2026-12-08 12:04:05.123456+09'),
      ('${org}', '${channel}', '${uuid(22)}', '${member}', '${uuid(9)}', 2, 5, '', true, NULL);
    INSERT INTO channel_log VALUES
      ('${org}', '${channel}', 4, '${uuid(21)}', '${member}', '${uuid(11)}', 'edit'),
      ('${org}', '${channel}', 5, '${uuid(22)}', '${member}', '${uuid(12)}', 'delete');`;
  const verify = (change = '') => verifyWrites(async query => execFileSync('docker',
    ['exec', '-i', postgres!, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres'],
    {input: setup + change + query, encoding: 'utf8', timeout: 10_000}), org, [channel], [2], accepted);
  assert.deepEqual(await verify(), {loggedOnce: true, stateMatches: true});
  for (const [version, value] of [[3, timestamp], [4, different], [4, null], [5, timestamp]] as const) {
    const change = `UPDATE messages SET edited_at=${value === null ? 'NULL' : `'${value}'`} WHERE version=${version};`;
    assert.deepEqual(await verify(change), {loggedOnce: true, stateMatches: false});
  }
});
