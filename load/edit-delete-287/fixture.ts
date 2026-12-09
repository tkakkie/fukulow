import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { seed, type Stack } from '../slice5/stack.ts';
import { databaseQuery } from './database-io.ts';
import { bodies, type BodyKind } from './bodies.ts';
import { targets, type Target } from './plan.ts';
import { targetCapacity, type Scale } from './workload.ts';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const literal = (s: string) => "'" + s.replaceAll("'", "''") + "'";
export type Fixture = Awaited<ReturnType<typeof populate>>;

export function fixtureSql(organization: string, channels: string[], profile: Scale) {
  assert.ok([organization, ...channels].every(id => uuid.test(id)));
  assert.equal(channels.length, profile.channels);
  const capacity = targetCapacity(profile);
  const reserved = capacity.reduce((sum, row) => sum + row.count, 0);
  assert.ok(reserved < profile.messages);
  const filler = profile.messages - reserved;
  const bodyRows = (['typical', 'maximum', 'expansion'] as const).map(kind => [kind, bodies(kind)[0]]);
  bodyRows.push(['filler', '日'.repeat(60)]);
  return `BEGIN;
    SET LOCAL statement_timeout = 0;
    SET LOCAL transaction_timeout = 0;
    CREATE TEMP TABLE ed_ch ON COMMIT DROP AS
      SELECT id, ord::int - 1 AS idx FROM unnest(ARRAY[${channels.map(literal)}]::uuid[]) WITH ORDINALITY t(id, ord);
    CREATE TEMP TABLE ed_member ON COMMIT DROP AS
      SELECT substring(a.email FROM '^member-(\\d+)@')::int AS idx, u.id FROM users u JOIN accounts a ON a.id = u.account_id
      WHERE u.organization_id = '${organization}' AND a.email LIKE 'member-%';
    CREATE TEMP TABLE ed_body(kind text PRIMARY KEY, body text) ON COMMIT DROP;
    INSERT INTO ed_body VALUES ${bodyRows.map(row => '(' + row.map(literal).join(',') + ')')};
    CREATE TEMP TABLE ed_terms ON COMMIT DROP AS
      SELECT kind, term FROM ed_body CROSS JOIN LATERAL public.fukulow_search_terms(body) t(term);
    CREATE TEMP TABLE ed_targets(kind text, channel int, member int, copies int) ON COMMIT DROP;
    INSERT INTO ed_targets VALUES ${capacity.map(row => `('${row.kind}',${row.channel},${row.member},${row.count})`)};
    CREATE TEMP TABLE ed_plan ON COMMIT DROP AS
      SELECT kind, channel, member, row_number() OVER (PARTITION BY channel ORDER BY kind COLLATE pg_catalog."C", member, copy) AS seq
      FROM (SELECT kind, channel, member, generate_series(1, copies) AS copy FROM ed_targets
        UNION ALL
        SELECT 'filler', n % ${profile.channels}, (n / ${profile.channels}) % ${profile.members}, n FROM generate_series(0,${filler - 1}) n) entries;
    ANALYZE ed_plan;
    ANALYZE ed_terms;
    INSERT INTO messages (organization_id, id, channel_id, seq, sender, client_message_id, body)
      SELECT '${organization}', md5('287/m/' || p.channel || '/' || p.seq)::uuid, ch.id, p.seq, m.id,
        md5('287/c/' || p.channel || '/' || p.seq)::uuid, b.body
      FROM ed_plan p JOIN ed_ch ch ON ch.idx = p.channel JOIN ed_member m ON m.idx = p.member JOIN ed_body b USING(kind)
      ORDER BY p.channel, p.seq;
    INSERT INTO channel_message_sequences (organization_id, channel_id, seq)
      SELECT '${organization}', ch.id, max(p.seq) FROM ed_plan p JOIN ed_ch ch ON ch.idx = p.channel GROUP BY ch.id
      ON CONFLICT (organization_id, channel_id) DO UPDATE SET seq = EXCLUDED.seq;
    ANALYZE messages;
    INSERT INTO message_search_terms (organization_id, channel_id, term, created_at, message_id)
      SELECT m.organization_id, m.channel_id, t.term, m.created_at, m.id FROM ed_plan p
      JOIN ed_ch ch ON ch.idx = p.channel JOIN messages m
        ON m.organization_id = '${organization}' AND m.channel_id = ch.id AND m.seq = p.seq
      JOIN ed_terms t USING (kind);
    COMMIT;`;
}

function stackTargetId(channel: number, seq: number) {
  return createHash('md5').update(`287/m/${channel}/${seq}`).digest('hex')
    .replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
}

export async function populate(stack: Stack, profile: Scale, signal: AbortSignal) {
  signal.throwIfAborted();
  const {organization, channels, tokens} = await seed(stack, profile);
  await databaseQuery(stack, fixtureSql(organization, channels, profile), signal);
  await databaseQuery(stack, 'VACUUM (FREEZE, ANALYZE);\nCHECKPOINT;', signal);
  assert.equal(Number(stack.sql(`SELECT count(*) FROM messages WHERE organization_id='${organization}'`)), profile.messages);
  const members = JSON.parse(stack.sql(`SELECT json_agg(u.id ORDER BY substring(a.email FROM '^member-(\\d+)@')::int)
    FROM users u JOIN accounts a ON a.id = u.account_id WHERE u.organization_id = '${organization}' AND a.email LIKE 'member-%'`)) as string[];
  assert.equal(members.length, profile.members);
  const heads = channels.map(channel => Number(stack.sql(`SELECT seq FROM channel_message_sequences
    WHERE organization_id='${organization}' AND channel_id='${channel}'`)));
  assert.equal(heads.reduce((sum, count) => sum + count, 0), profile.messages);
  const capacity = targetCapacity(profile);
  const targetLists: Record<BodyKind, Target[]> = {typical: [], maximum: [], expansion: []};
  const byChannel = new Map<number, number>();
  // Filler sorts between expansion and maximum and owns its own prefix of each Channel.
  for (const kind of ['expansion', 'filler', 'maximum', 'typical'] as const) {
    if (kind === 'filler') {
      for (const [i, head] of heads.entries()) {
        const reserved = capacity.filter(row => row.channel === i).reduce((sum, row) => sum + row.count, 0);
        byChannel.set(i, (byChannel.get(i) ?? 0) + head - reserved);
      }
      continue;
    }
    for (const row of capacity.filter(row => row.kind === kind).sort((a, b) => a.member - b.member)) {
      for (let i = 0; i < row.count; i++) {
        const seq = (byChannel.get(row.channel) ?? 0) + 1;
        byChannel.set(row.channel, seq);
        targetLists[kind].push({id: stackTargetId(row.channel, seq), member: row.member, channel: row.channel, version: seq});
      }
    }
  }
  return {organization, channels, heads, members, tokens, targets: () => ({
    typical: targets(targetLists.typical), maximum: targets(targetLists.maximum), expansion: targets(targetLists.expansion),
  })};
}
