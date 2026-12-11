import type { Create } from './evidence.ts';
import { sqlUuid, type Fixture } from './fixture.ts';
import type { Stack } from './stack.ts';

export type Committed = { channel: string; id: string; client: string; seq: number; sender: string;
  mentions: string[]; deleted: boolean; topic: string | null };

export function committedCreates(sql: Stack['sql'], fixture: Fixture) {
  const committed: Committed[] = JSON.parse(sql(`
    SELECT COALESCE(json_agg(row_to_json(r) ORDER BY channel, seq), '[]') FROM (
      SELECT m.channel_id AS channel, m.id, m.client_message_id AS client, m.seq, m.sender, m.deleted, m.topic_id AS topic,
        ARRAY(SELECT x.member_id FROM message_mentions x
          WHERE x.organization_id=m.organization_id AND x.channel_id=m.channel_id AND x.message_id=m.id ORDER BY x.member_id) AS mentions
      FROM messages m WHERE m.organization_id=${sqlUuid(fixture.org)}
    ) r;`));
  const slots = new Map(fixture.schedule.map(slot => [slot.client, slot]));
  const channelsByMember = new Map(fixture.pages.map(page => [page.member, new Set(page.channels)]));
  const creates: Create[] = [], problems: string[] = [];
  const seen = new Set<string>();
  for (const message of committed) {
    const slot = slots.get(message.client);
    if (!slot || seen.has(message.client) || slot.channelId !== message.channel || slot.sender !== message.sender || message.deleted || message.topic !== null ||
        JSON.stringify(slot.mentions) !== JSON.stringify(message.mentions)) {
      if (problems.length === 0) problems.push('Committed Create does not match the fixed fixture');
    }
    seen.add(message.client);
    const eligible = message.deleted ? [] : fixture.pages.filter(page => page.member !== message.sender &&
      channelsByMember.get(page.member)?.has(message.channel) && (slot?.kind === 'dm' || message.mentions.includes(page.member))).map(page => page.member);
    creates.push({ org: fixture.org, channel: message.channel, id: message.id, seq: message.seq, sender: message.sender, eligible, burst: slot?.burst });
  }
  return { committed, seen, creates, problems };
}
