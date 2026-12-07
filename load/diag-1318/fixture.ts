import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixtureSize } from '../diag-621/w1-fixture/build.ts';
import { scopedChannels } from '../diag-621/w1-fixture/case.ts';
import { channelCount } from './plan.ts';

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
export const expectedDatabaseBytes = 34_471_335_615;

export async function fixtureInput(dir: string, sha256: string, rehearsal = false) {
  assert.match(sha256, /^[a-f0-9]{64}$/, 'expected W1 dump SHA-256');
  const dump = join(dir, 'fixture.dump');
  const meta = JSON.parse(readFileSync(join(dir, 'fixture-meta.json'), 'utf8'));
  const test = JSON.parse(readFileSync(join(dir, 'case.json'), 'utf8'));
  assert.ok(meta.scale === 'full' || (rehearsal && meta.scale === 'small'), 'Stage W needs full W1 export');
  assert.deepEqual(meta.size, fixtureSize(meta.scale));
  assert.ok(positive(meta.sizesBytes?.database), 'unreadable export database size');
  assert.match(meta.commit, /^[a-f0-9]{40}$/);
  assert.match(test.organization, uuid);
  assert.equal(new Set(test.channels).size, scopedChannels);
  assert.ok(Array.isArray(test.channels) && test.channels.length === scopedChannels &&
    test.channels.every((id: string) => uuid.test(id)));
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(dump)) hash.update(chunk);
  assert.equal(hash.digest('hex'), sha256, 'W1 dump hash mismatch');
  return {dump, organization: test.organization as string, commit: meta.commit as string, bytes: meta.sizesBytes.database as number, sha256};
}

export function sendChannels(sql: (query: string) => string, organization: string) {
  assert.match(organization, uuid);
  const result = JSON.parse(sql(`SELECT json_agg(json_build_object('id', c.id, 'visibility', c.visibility,
      'allocator', s.seq, 'lastMessage', (SELECT max(m.seq) FROM messages m
        WHERE m.organization_id=c.organization_id AND m.channel_id=c.id),
      'lastEvent', (SELECT max(l.event_seq) FROM channel_log l
        WHERE l.organization_id=c.organization_id AND l.channel_id=c.id)) ORDER BY r.n)
    FROM repro_channels r JOIN channels c ON c.id=r.id AND c.organization_id='${organization}'
    LEFT JOIN channel_message_sequences s ON s.organization_id=c.organization_id AND s.channel_id=c.id
    WHERE NOT r.base`));
  assert.ok(Array.isArray(result) && result.length === channelCount &&
    new Set(result.map(row => row.id)).size === channelCount &&
    result.every(row => uuid.test(row.id) && row.visibility === 'public'), 'expected 200 public W1 Send Channels');
  assert.ok(result.every(row => positive(row.allocator) && row.allocator >= row.lastMessage &&
    row.allocator === row.lastEvent && positive(row.lastMessage)), 'W1 fixture cannot Send: missing or inconsistent Channel history');
  assert.equal(sql("SELECT to_regclass('public._sqlx_migrations') IS NOT NULL"), 't', 'W1 fixture has no SQLx migration history');
  return result.map(row => row.id as string);
}

export function seedMember(sql: (query: string) => string, organization: string) {
  assert.match(organization, uuid);
  const token = randomBytes(32).toString('hex');
  const email = `stage-w-${randomBytes(16).toString('hex')}@example.invalid`;
  sql(`WITH account AS (
    INSERT INTO accounts(id,email,password_hash) VALUES (gen_random_uuid(),'${email}','measurement-only') RETURNING id
  ), member AS (
    INSERT INTO users(organization_id,id,account_id,name,role)
      SELECT '${organization}',gen_random_uuid(),id,'Stage W Member','member' FROM account RETURNING account_id
  )
  INSERT INTO account_sessions(token_hash,account_id)
    SELECT sha256(convert_to('${token}','UTF8')),account_id FROM member;`);
  return token;
}

export function assertW1Visibility(sql: (query: string) => string) {
  const row = JSON.parse(sql(`SELECT jsonb_build_object('tuples', c.reltuples, 'pages', c.relpages,
    'visible', vm.all_visible, 'frozen', vm.all_frozen, 'heapPages', pg_relation_size(c.oid) / current_setting('block_size')::int)
    FROM pg_class c CROSS JOIN LATERAL pg_visibility_map_summary(c.oid) vm
    WHERE c.oid='public.message_search_terms'::regclass;`));
  assert.ok(Number.isFinite(row.tuples) && row.tuples > 0 && positive(row.pages) && positive(row.visible) &&
    positive(row.heapPages) && Number.isSafeInteger(row.frozen) && row.frozen >= 0 &&
    row.frozen <= row.visible && row.visible < row.heapPages, 'W1 restore did not preserve analyzed terms and the visibility tail');
  return row;
}
