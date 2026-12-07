import { isDeepStrictEqual } from 'node:util';
import type { Fixture } from '../../diag-621/wal/wal-fixture.ts';
import { firstPosition, pageSize, scopeSql, shortError, type Position, type Row } from '../d3r/path.ts';
import { appQuery, type Target } from '../d3r-diag/psql.ts';
import { literal, member, org } from '../seed.ts';
import { classes } from './config.ts';
import { ownerScope, seal } from './fixture.ts';
import { accepted, makeCase, withPages, wordsFor, type Case } from './search.ts';

export type Exact = { id: string; passed: boolean; detail?: unknown };
export const exactIds = [...Object.keys(classes).map(id => 'exhausted/' + id), 'short-rejected', 'short-mixed',
  'tail', 'dirty', 'deleted', 'equal-timestamp/nonmonotonic-seq', 'foreign-Organization', 'private-nonmember'];

const main = '621b0000-0000-4000-b000-000000000001';
const privateChannel = '621b0000-0000-4000-b000-000000000002';
const o1 = org(1);
const o2 = org(2);
const idAt = (i: number) => `621b0000-0000-4000-c000-${i.toString(16).padStart(12, '0')}`;

async function seed(fixture: Fixture) {
  await fixture.psql(`INSERT INTO public.channels (organization_id, id, name, visibility) VALUES
      ('${o1}', '${main}', 'Block filter exactness', 'public'),
      ('${o2}', '${main}', 'Block filter foreign', 'public'),
      ('${o1}', '${privateChannel}', 'Block filter private', 'private');
    INSERT INTO public.channel_members (organization_id, channel_id, member_id)
      VALUES ('${o1}', '${privateChannel}', '${member(1, 3)}');
    SET session_replication_role = replica;
    WITH input(organization_id, channel_id, i, body, deleted) AS (
      SELECT '${o1}'::uuid, '${main}'::uuid, i, '確認 ' || CASE WHEN i % 2 = 0 THEN ' x ' ELSE ' ' END ||
        CASE WHEN i <= 2 THEN 'x%y ' ELSE '' END ||
        CASE WHEN i % 8 = 0 THEN '00 99 ' ELSE '00 ' END ||
        CASE WHEN i % 3 = 0 THEN '${classes.long}' ELSE '' END || repeat(' pad', 200), false
      FROM generate_series(1, 67) i
      UNION ALL VALUES ('${o2}'::uuid, '${main}'::uuid, 70, 'foreignonly', false),
        ('${o1}', '${privateChannel}', 71, 'privateonly', false),
        ('${o1}', '${main}', 72, 'deletedonly', true)
    )
    INSERT INTO public.messages (organization_id, id, channel_id, seq, sender, client_message_id,
      body, created_at, version, send_digest, deleted)
    SELECT organization_id, ('621b0000-0000-4000-c000-' || lpad(to_hex(i), 12, '0'))::uuid,
      channel_id, i, '${member(1, 1)}', md5('exactness/' || i)::uuid, body,
      '2026-12-03 00:00:00+00'::timestamptz + (CASE WHEN i = 5 THEN 1 WHEN i = 43 THEN -1 ELSE 0 END) * interval '1 day',
      i, sha256(i::text::bytea), deleted FROM input;`);
  await fixture.psql(ownerScope(o1) + seal(o1, main, true), ownerScope(o1) + seal(o1, privateChannel, true),
    ownerScope(o2) + seal(o2, main, true));
  await fixture.psql(`SET session_replication_role = replica;
    INSERT INTO public.messages (organization_id, id, channel_id, seq, sender, client_message_id,
      body, created_at, version, send_digest)
    VALUES ('${o1}', '${idAt(73)}', '${main}', 73, '${member(1, 1)}', md5('exactness/73')::uuid,
      'tailneedle', '2026-12-02 00:00:00+00', 73, sha256('tail'::bytea));`);
}

export async function exactness(fixture: Fixture, target: Target,
  onCancelled: (target: Target, c: Case) => Promise<void>): Promise<Exact[]> {
  await seed(fixture);
  const foreign = { ...target, organization: o2 };
  const foreignFacts = (t: Target) => withPages(t, async (block, _plain, query) => {
    const census = JSON.parse(await appQuery(query, t, `SELECT json_build_array(
      (SELECT count(*) FROM public.messages WHERE organization_id = '${o2}' AND channel_id = '${main}'),
      (SELECT count(*) FROM block_filter.blocks WHERE organization_id = '${o2}' AND channel_id = '${main}'),
      (SELECT count(*) FROM block_filter.coverage WHERE organization_id = '${o2}' AND channel_id = '${main}'));`));
    const page = await block(makeCase([main], ['foreignonly']));
    return { census, ids: page.rows.map(row => row[0]) };
  }, c => onCancelled(t, c));
  const foreignControl = await foreignFacts(foreign);
  const foreignDenial = await foreignFacts(target);
  return withPages(target, async (block, plain, query) => {
    const checks: Exact[] = [];
    const add = (id: string, passed: boolean, detail?: unknown) => checks.push({ id, passed, detail });
    const match = async (raw: string, channels = [main]) => {
      const c = makeCase(channels, await accepted(query, target, raw));
      const [got, expected] = [await block(c), await plain(c)];
      return { ids: got.rows.map(row => row[0]), same: isDeepStrictEqual(got.rows, expected.rows), work: got.work };
    };

    const tied: Row[] = [];
    for (const [name, raw] of Object.entries(classes)) {
      const c = makeCase([main], await accepted(query, target, raw));
      let before: Position = firstPosition;
      if (name === 'deep') {
        const anchor = (await plain(c, 39)).rows[0];
        if (!anchor) continue;
        before = [anchor[1], anchor[0]];
      }
      let visited = 0;
      let same = true;
      let pages = 0;
      let total = 0;
      for (let page = 0; page < 6; page++) {
        const q = { ...c, before };
        const { rows } = await block(q);
        const expected = await plain(q);
        if (page === 0) total = expected.count;
        same = same && isDeepStrictEqual(rows, expected.rows);
        const shown = rows.slice(0, pageSize);
        if (name === 'common') tied.push(...shown);
        visited += shown.length;
        pages++;
        if (rows.length <= pageSize) {
          add('exhausted/' + name, same && visited === total, { pages, visited, total });
          break;
        }
        before = [shown.at(-1)![1], shown.at(-1)![0]];
      }
    }
    add('equal-timestamp/nonmonotonic-seq', tied.length === 67 && tied[0]?.[0] === idAt(5) &&
      tied[1]?.[0] === idAt(67) && tied.at(-1)?.[0] === idAt(43));
    const rejected = await wordsFor(query, target, 'x Ａ');
    add('short-rejected', rejected.rejected === shortError, rejected);
    const mixed = await match('確認 x');
    add('short-mixed', mixed.same && mixed.ids.includes(idAt(66)) && !mixed.ids.includes(idAt(67)), mixed);
    const tail = await match('tailneedle');
    add('tail', tail.same && isDeepStrictEqual(tail.ids, [idAt(73)]), tail);
    const deleted = await match('deletedonly');
    add('deleted', deleted.same && deleted.ids.length === 0 && deleted.work.positive > 0, deleted);
    add('foreign-Organization', isDeepStrictEqual(foreignControl, { census: [1, 1, 1], ids: [idAt(70)] }) &&
      isDeepStrictEqual(foreignDenial, { census: [0, 0, 0], ids: [] }), { foreignControl, foreignDenial });

    const visibilityFor = async (actor: 2 | 3) => JSON.parse(await appQuery(query, target,
      `SELECT row_to_json(s) FROM (${scopeSql([1, actor])}) s;`)) as { scopes: string[]; current_member: boolean };
    const visibility = await visibilityFor(2);
    const visible = visibility.scopes.filter(id => id === main || id === privateChannel);
    const denied = await match('privateonly', visible);
    const granted = await visibilityFor(3);
    const control = await match('privateonly', granted.scopes.filter(id => id === privateChannel));
    add('private-nonmember', visibility.current_member && granted.current_member && isDeepStrictEqual(visible, [main]) &&
      denied.same && denied.ids.length === 0 && control.same && isDeepStrictEqual(control.ids, [idAt(71)]),
    { visible, denied, granted: granted.scopes.includes(privateChannel), control });

    const before = await match('dirtyneedle');
    await fixture.psql(`BEGIN;
      UPDATE public.messages SET body = 'dirtyneedle' WHERE organization_id = '${o1}' AND id = '${idAt(1)}';
      UPDATE block_filter.blocks SET dirty = true WHERE organization_id = '${o1}' AND channel_id = '${main}'
        AND 1 BETWEEN lo_seq AND hi_seq;
      COMMIT;`);
    const after = await match('dirtyneedle');
    add('dirty', before.same && before.ids.length === 0 && after.same && after.work.dirty > 0 &&
      isDeepStrictEqual(after.ids, [idAt(1)]), { before, after });
    return checks;
  }, c => onCancelled(target, c));
}
