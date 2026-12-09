import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { accepted, channel, different, member, org, timestamp, uuid } from './correctness.fixture.ts';
import { verifyWrites } from './correctness.ts';

test('PostgreSQL verification detects edited_at drift for each operation', async () => {
  const postgres = process.env.EDIT_DELETE_287_TEST_POSTGRES_CONTAINER;
  assert.ok(postgres, 'Set EDIT_DELETE_287_TEST_POSTGRES_CONTAINER to the PostgreSQL test container');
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
    ['exec', '-i', postgres, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'],
    {input: setup + change + query, encoding: 'utf8', timeout: 10_000}), org, [channel], [2], accepted);
  assert.deepEqual(await verify(), {loggedOnce: true, stateMatches: true});
  for (const [version, value] of [[3, timestamp], [4, different], [4, null], [5, timestamp]] as const) {
    const change = `UPDATE messages SET edited_at=${value === null ? 'NULL' : `'${value}'`} WHERE version=${version};`;
    assert.deepEqual(await verify(change), {loggedOnce: true, stateMatches: false});
  }
});
