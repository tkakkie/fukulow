import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkEmptyMutes, fillMutes, fixtureChannelIds, layoutRelations } from './fixture.ts';

test('W0 requires an empty mute table and candidate RLS includes that table', () => {
  assert.equal(layoutRelations('base').includes('channel_mutes'), false);
  assert.deepEqual(layoutRelations('candidate'), [...layoutRelations('base'), 'channel_mutes']);
  checkEmptyMutes({ sql: () => 't' });
  assert.throws(() => checkEmptyMutes({ sql: () => 'f' }), /not empty/);
});

test('the W1 fill verifies all 800,000 rows before running VACUUM ANALYZE', () => {
  const organization = '12345678-0000-4000-8000-000000000000';
  const fixture = {
    organization, channels: fixtureChannelIds(), members: 4000,
    generation: 'test-generation', member: 'reader', memberIds: ['reader'], revision: '0', unreadTopics: 108,
  };
  const queries: string[] = [];
  fillMutes({ sql: query => { queries.push(query); return '800000'; } }, fixture);
  assert.match(queries[0], /INSERT INTO channel_mutes/);
  assert.ok(queries[0].includes(organization));
  assert.match(queries[0], /u.deactivated_at IS NULL/);
  assert.match(queries[0], /c.kind = 'channel' AND c.visibility = 'public' AND c.archived_at IS NULL/);
  assert.match(queries[0], /current_user = pg_get_userbyid/);
  assert.deepEqual(queries.slice(1), ['VACUUM ANALYZE;']);
  queries.length = 0;
  assert.throws(() => fillMutes({ sql: query => { queries.push(query); return '799999'; } }, fixture), /incomplete/);
  assert.equal(queries.length, 1);
});
