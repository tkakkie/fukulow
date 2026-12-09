import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixtureSize } from '../diag-621/w1-fixture/build.ts';
import { scopedChannels } from '../diag-621/w1-fixture/case.ts';
import { channelCount } from './plan.ts';

export const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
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
  const size = fixtureSize(meta.scale);
  const messages = size.baseMessages + size.churnBatchSize * size.churnBatches + size.ties + 1;
  assert.equal(meta.rowCounts?.messages, messages, 'W1 metadata Message count mismatch');
  assert.ok(positive(meta.rowCounts?.messageSearchTerms), 'W1 metadata term count missing');
  return {dump, organization: test.organization as string, channels: test.channels as string[], commit: meta.commit as string,
    bytes: meta.sizesBytes.database as number, sha256, messages, terms: meta.rowCounts.messageSearchTerms as number, size, small: meta.scale === 'small'};
}

export function sendChannels(sql: (query: string) => string, organization: string) {
  assert.match(organization, uuid);
  const result = JSON.parse(sql(`SELECT json_agg(json_build_object('id', c.id, 'visibility', c.visibility) ORDER BY r.n)
    FROM repro_channels r JOIN channels c ON c.id=r.id AND c.organization_id='${organization}' WHERE NOT r.base`));
  assert.ok(Array.isArray(result) && result.length === channelCount &&
    new Set(result.map(row => row.id)).size === channelCount &&
    result.every(row => uuid.test(row.id) && row.visibility === 'public'), 'expected 200 public W1 Send Channels');
  assert.equal(sql("SELECT to_regclass('public._sqlx_migrations') IS NOT NULL"), 't', 'W1 fixture has no SQLx migration history');
  assert.equal(sql(historySql(organization)), 't', 'W1 fixture cannot Send: missing or inconsistent Channel history');
  return result.map(row => row.id as string);
}

// The retained Message is its Create event. channel_log contains only mutations.
const historySql = (organization: string) => `WITH events AS (
  SELECT organization_id, channel_id, seq FROM messages
  UNION ALL SELECT organization_id, channel_id, event_seq FROM channel_log
), ranges AS (
  SELECT organization_id, channel_id, min(seq) AS first, max(seq) AS last,
    count(*) AS events, count(DISTINCT seq) AS positions FROM events GROUP BY 1, 2
)
SELECT NOT EXISTS (
  SELECT FROM ranges r FULL JOIN channel_message_sequences a USING (organization_id, channel_id)
  WHERE r.first IS DISTINCT FROM 1 OR r.last IS DISTINCT FROM a.seq OR r.positions <> r.events OR r.last <> r.events
) AND NOT EXISTS (
  SELECT FROM repro_channels r WHERE NOT base AND NOT EXISTS (
    SELECT FROM ranges h WHERE h.organization_id = '${organization}' AND h.channel_id = r.id
  )
);`;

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
