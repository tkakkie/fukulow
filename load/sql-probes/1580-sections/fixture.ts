import type { Stack } from '../../slice5/stack.ts';
import { seedList } from '../1579-channel-list/fixture.ts';
import { enableForceRls } from '../519-unread-counts/counts-explain-sql.ts';
import { workload } from './options.ts';

export type Variant = 'base' | 'W0' | 'W1';
export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const relations = ['users', 'channels', 'channel_members', 'member_sections', 'member_section_generations', 'member_section_placements'];
export const layoutRelations = (kind: 'base' | 'candidate') => kind === 'base' ? relations : [...relations, 'channel_mutes'];

export function fixtureChannelIds() {
  return Array.from({ length: workload().channels }, (_, i) => '15800000-0000-4000-8000-' + (i + 1).toString(16).padStart(12, '0'));
}

export async function seedSections(stack: Stack, kind: 'base' | 'candidate') {
  // The same IDs make a raw byte comparison meaningful across freshly seeded stacks.
  const seeded = await seedList(stack, false, workload(), fixtureChannelIds());
  enableForceRls(stack, layoutRelations(kind));
  const { organization: org, channels, members } = seeded.evidence;
  // This D fixture contains exclusively active public ordinary Channels and active non-Guest Members.
  const valid = stack.sql(`SELECT
    (SELECT count(*) = ${members} AND bool_and(deactivated_at IS NULL AND role <> 'guest')
     FROM users WHERE organization_id = '${org}')
    AND (SELECT count(*) = ${channels.length} AND bool_and(kind = 'channel' AND visibility = 'public' AND archived_at IS NULL)
     FROM channels WHERE organization_id = '${org}');`);
  if (valid !== 't') throw new Error('D-100 r1 access shape differs from the fixture');
  return seeded;
}

export function checkEmptyMutes(stack: Pick<Stack, 'sql'>) {
  if (stack.sql('SELECT NOT EXISTS (SELECT FROM channel_mutes);') !== 't') throw new Error('W0 channel_mutes is not empty');
}

export function fillMutes(stack: Pick<Stack, 'sql'>, fixture: Awaited<ReturnType<typeof seedSections>>['evidence']) {
  const { organization, members, channels } = fixture;
  if (!uuid.test(organization)) throw new Error('Invalid D-100 Organization ID');
  // stack.sql connects as fukulow, the migration owner. All verified D-100 Members may read all its Channels.
  const count = stack.sql(`WITH inserted AS (
    INSERT INTO channel_mutes (organization_id, member_id, channel_id)
    SELECT u.organization_id, u.id, c.id FROM users u
    JOIN channels c ON c.organization_id = u.organization_id
    WHERE u.organization_id = '${organization}' AND u.deactivated_at IS NULL
      AND c.kind = 'channel' AND c.visibility = 'public' AND c.archived_at IS NULL
      AND current_user = pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = 'channel_mutes'::regclass))
    RETURNING 1
  ) SELECT count(*) FROM inserted;`);
  if (Number(count) !== members * channels.length) throw new Error('W1 mute fill is incomplete or used a different role');
  stack.sql('VACUUM ANALYZE;');
}
