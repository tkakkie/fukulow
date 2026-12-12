import { buildFixture } from '../../move/fixture.ts';
import { plan } from '../../move/plan.ts';
import type { Stack } from '../../slice5/stack.ts';
import { countRelations, enableForceRls } from '../519-unread-counts/counts-explain-sql.ts';
import { filledDescription } from './body.ts';
import { selectMembers, signInMembers } from './members.ts';
import { clients, type Workload } from './options.ts';

export const listRelations = ['users', 'channels', 'channel_members', ...countRelations];

export async function seedList(stack: Stack, smoke: boolean, shape: Workload, channelIds?: readonly string[]) {
  const selected = selectMembers(clients[3]);
  const { data, password } = await buildFixture(stack, { ...plan(smoke), members: shape.members },
    { part: 'D', size: smoke ? 2 : 100, round: 1, arm: 'baseline' },
    { reader: selected[0].memberId, members: selected.slice(1).map(member => member.memberId), channels: channelIds });
  enableForceRls(stack, listRelations);
  const org = data.organization;
  const fixture = JSON.parse(stack.sql(`
WITH reader AS (
  SELECT id, membership_revision FROM users
  WHERE organization_id = '${org}' AND name = 'Reader' AND deactivated_at IS NULL AND role = 'member'
)
SELECT json_build_object(
  'member', (SELECT id FROM reader),
  'revision', (SELECT membership_revision::text FROM reader),
  'members', (SELECT count(*) FROM users WHERE organization_id = '${org}'),
  'channels', (SELECT json_agg(id ORDER BY lower(name COLLATE "C"), id) FROM channels WHERE organization_id = '${org}'
    AND kind = 'channel' AND visibility = 'public' AND archived_at IS NULL),
  'unreadTopics', (SELECT count(*)
    FROM reader r
    JOIN channel_read_positions p ON p.organization_id = '${org}' AND p.member_id = r.id
    JOIN topics t ON (t.organization_id, t.channel_id) = (p.organization_id, p.channel_id)
    LEFT JOIN topic_read_positions tr ON (tr.organization_id, tr.channel_id, tr.topic_id, tr.member_id)
      = (t.organization_id, t.channel_id, t.id, r.id)
    WHERE t.last_seq > COALESCE(tr.read_seq, p.initial_seq)
      AND EXISTS (SELECT 1 FROM messages m WHERE (m.organization_id, m.channel_id, m.topic_id)
        = (t.organization_id, t.channel_id, t.id) AND m.seq > COALESCE(tr.read_seq, p.initial_seq)
        AND m.sender <> r.id AND NOT m.deleted)));
`)) as { member: string; revision: string; members: number; channels: string[]; unreadTopics: number };
  if (fixture.channels?.length !== shape.channels || fixture.unreadTopics !== shape.unreadTopics ||
    fixture.members !== shape.members || !data.channels.every(id => fixture.channels.includes(id)) || fixture.member !== selected[0].memberId)
    throw new Error('D fixture does not match the expected Channels, unread Topics or Members: ' + JSON.stringify(fixture));
  const members = await signInMembers(stack.base, org, selected, password, data.reader);
  const evidence = { ...fixture, organization: org, generation: data.generation, memberIds: members.map(member => member.memberId) };
  return { data, members, evidence };
}

export function checkDescriptions(stack: Stack, fill: boolean) {
  const matching = fill ? `description IS NOT DISTINCT FROM '${filledDescription}'` : 'description IS NULL';
  const mismatch = stack.sql(`SELECT count(*) FROM channels WHERE kind = 'channel' AND NOT (${matching});`);
  if (mismatch !== '0') throw new Error('Stored ordinary Channel descriptions differ from ' + (fill ? 'W1' : 'W0'));
}

export function fillDescriptions(stack: Stack) {
  stack.sql(`UPDATE channels SET description = '${filledDescription}' WHERE kind = 'channel';\nVACUUM ANALYZE;`);
  checkDescriptions(stack, true);
}
