import { createHash } from 'node:crypto';
import { createLog } from '../channel-log.ts';
import { disableMaintenance } from '../diag-621/c3-fixture.ts';
import { buildFixture, head, shortBody, type Fixture } from '../move/fixture.ts';
import { plan } from '../move/plan.ts';
import { settleSQL } from '../slice5/fixture.ts';
import type { Stack } from '../slice5/stack.ts';
import { topicNames } from './plan.ts';

export type TopicFixture = Fixture & { roots: string[] };
type FixtureStack = Pick<Stack, 'base' | 'env' | 'sql'>;

export function fingerprint(sql: FixtureStack['sql'], data: TopicFixture) {
  const { organization: org, chain, roots } = data;
  const rows = JSON.parse(sql(`WITH expected(name,id) AS (
      SELECT * FROM unnest(ARRAY[${topicNames.map(name => `'${name}'`).join(',')}]::text[],
        ARRAY[${roots.map(id => `'${id}'`).join(',')}]::uuid[])
    ), actual_roots AS (
      SELECT m.id, m.seq, m.sender, m.client_message_id, m.body, m.topic_id
      FROM expected e JOIN topics t ON t.name=e.name JOIN messages m ON m.topic_id=t.id AND m.id=e.id
      WHERE (t.organization_id,t.channel_id)=('${org}','${chain.channel}')
        AND (m.organization_id,m.channel_id)=('${org}','${chain.channel}') AND m.reply_to_id IS NULL AND NOT m.deleted
    ) SELECT json_build_object(
      'members',(SELECT count(*) FROM users WHERE organization_id='${org}'),
      'topics',(SELECT count(*) FROM topics WHERE organization_id='${org}' AND channel_id='${chain.channel}'),
      'head',(SELECT seq FROM channel_message_sequences WHERE organization_id='${org}' AND channel_id='${chain.channel}'),
      'roots',(SELECT count(*) FROM actual_roots),
      'rootsDigest',(SELECT encode(sha256(convert_to(string_agg(actual_roots::text,',' ORDER BY seq),'UTF8')),'hex') FROM actual_roots),
      'membersDigest',(SELECT encode(sha256(convert_to(string_agg(id::text,',' ORDER BY id),'UTF8')),'hex')
        FROM users WHERE organization_id='${org}'),
      'topicsDigest',(SELECT encode(sha256(convert_to(string_agg(row(id,name,first_seq,last_seq,message_count)::text,',' ORDER BY id),'UTF8')),'hex')
        FROM topics WHERE organization_id='${org}' AND channel_id='${chain.channel}')
    );`)) as { members: number; topics: number; head: number; roots: number; membersDigest: string; topicsDigest: string; rootsDigest: string };
  if (rows.members !== 4000 || rows.topics !== 202 || rows.head !== chain.version + 100 || rows.roots !== 100 ||
      ![rows.membersDigest, rows.topicsDigest, rows.rootsDigest].every(digest => /^[a-f0-9]{64}$/.test(digest))) {
    throw new Error('Part D clone counts or fixture digest evidence differ');
  }
  return { ...rows, checksum: createHash('sha256').update(JSON.stringify(rows)).digest('hex') };
}

export async function seed(stack: FixtureStack) {
  const seeded = await buildFixture(stack, plan(false), { part: 'D', size: 100, round: 1, arm: 'baseline' });
  const { organization: org, chain } = seeded.data;
  const before = head(stack, seeded.data);
  const roots = JSON.parse(stack.sql(`BEGIN;
    INSERT INTO topics (organization_id, channel_id, id, name, first_seq, last_seq, message_count)
    SELECT '${org}', '${chain.channel}', gen_random_uuid(), name, ${before}+n, ${before}+n, 1
    FROM unnest(ARRAY[${topicNames.map(name => `'${name}'`).join(',')}]) WITH ORDINALITY AS names(name,n);
    WITH messages_added AS (
      INSERT INTO messages (organization_id,channel_id,id,sender,client_message_id,body,seq,topic_id)
      SELECT '${org}', '${chain.channel}', gen_random_uuid(),
        (SELECT id FROM users WHERE organization_id='${org}' AND name='Load Owner'),
        gen_random_uuid(), '${shortBody}', first_seq, id
      FROM topics WHERE (organization_id,channel_id)=('${org}','${chain.channel}')
        AND first_seq BETWEEN ${before+1} AND ${before+100}
      RETURNING id,seq
    ) SELECT json_agg(id ORDER BY seq) FROM messages_added;
    UPDATE channel_message_sequences SET seq=${before + 100} WHERE organization_id='${org}' AND channel_id='${chain.channel}';
    ${createLog(org, [chain.channel])}
    COMMIT;`)) as string[];
  if (roots.length !== 100 || roots.some(id => !/^[0-9a-f-]{36}$/.test(id))) throw new Error('Topic roots missing');
  stack.sql(disableMaintenance);
  stack.sql(settleSQL);
  const data = { ...seeded.data, roots };
  return { data, tokens: seeded.tokens, fingerprint: fingerprint(stack.sql, data) };
}
