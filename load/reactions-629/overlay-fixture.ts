import { readFileSync } from 'node:fs';
import { config, type Arm, type Cell } from './config.ts';
import { mixedOverlay, type MixedChannel } from './mixed-overlay.ts';

const { fixture, cells } = config.replay;
const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";

export function overlaySQL(arm: Arm, cell: Exclude<Cell, 'a'>, reactors: number, org: string, channel: MixedChannel) {
  const { name, id, tail } = channel;
  const size = cells[cell].overlayPositions;
  const seed = fixture.reactionOverlay.seed + '/' + name;
  const kinds = cell === 'b' ? mixedOverlay(arm, name)
    : Array.from({ length: size }, () => arm === 'A' ? 'reaction' : 'create');
  const first = tail - size;
  const deleted = cell === 'f' && arm === 'A';
  const emojis = (JSON.parse(readFileSync(new URL('../../contract/reactions/emoji.json', import.meta.url), 'utf8')) as
    { emoji: { emoji: string }[] }).emoji.slice(0, fixture.emoji.count).map(item => quote(item.emoji));
  return `BEGIN;
    CREATE TEMP TABLE overlay_members ON COMMIT DROP AS
      SELECT u.id, a.email, row_number() OVER (ORDER BY a.email COLLATE "C") - 1 AS n
      FROM users u JOIN accounts a ON a.id=u.account_id
      WHERE u.organization_id='${org}' AND u.deactivated_at IS NULL;
    CREATE TEMP TABLE overlay_positions ON COMMIT DROP AS
      SELECT ${first} + ord AS seq, kind, md5('${seed}/id/' || ord)::uuid AS id,
        md5('${seed}/client/' || ord)::uuid AS client_id,
        md5('${seed}/operation/' || ord)::uuid AS operation_id,
        ${cell === 'e' ? first : `${first} - ${size} + ord`} AS target_seq
      FROM unnest(ARRAY[${kinds.map(quote).join(',')}]) WITH ORDINALITY p(kind, ord);
    INSERT INTO messages (organization_id,id,channel_id,seq,sender,client_message_id,body)
      SELECT '${org}', p.id, '${id}', p.seq, m.id, p.client_id, 'Load test message'
      FROM overlay_positions p JOIN overlay_members m ON m.n=0 WHERE p.kind='create' ORDER BY p.seq;
    ${arm === 'B' ? `INSERT INTO channel_log (organization_id,channel_id,event_seq,kind,message_id,sender,client_message_id)
      SELECT organization_id,channel_id,seq,'create',id,sender,client_message_id FROM messages
      WHERE organization_id='${org}' AND channel_id='${id}' AND seq>${first} ORDER BY seq;` : `
    CREATE TEMP TABLE reaction_positions ON COMMIT DROP AS
      SELECT p.*, m.id AS message_id
      FROM overlay_positions p JOIN messages m ON m.organization_id='${org}' AND m.channel_id='${id}' AND m.seq=p.target_seq
      WHERE p.kind='reaction';
    CREATE TEMP TABLE overlay_emoji ON COMMIT DROP AS
      SELECT emoji, ord - 1 AS n FROM unnest(ARRAY[${emojis.join(',')}]) WITH ORDINALITY e(emoji, ord);
    INSERT INTO channel_log (organization_id,channel_id,event_seq,kind,message_id,sender,operation_id,emoji,present)
      SELECT '${org}', '${id}', p.seq, 'reaction', p.message_id, u.id, p.operation_id, e.emoji, true
      FROM reaction_positions p JOIN overlay_members u ON u.n=${cell === 'e' ? `p.seq - ${first} - 1` : 0}
      JOIN overlay_emoji e ON e.n=u.n % ${emojis.length} ORDER BY p.seq;
    UPDATE messages m SET reactions_version=p.version${deleted ? ", deleted=true, body=''" : ''}
      FROM (SELECT message_id, max(seq) AS version FROM reaction_positions GROUP BY message_id) p
      WHERE m.organization_id='${org}' AND m.channel_id='${id}' AND m.id=p.message_id;
    ${deleted ? '' : `INSERT INTO message_reactions (organization_id,message_id,member_id,emoji)
      SELECT '${org}', p.message_id, u.id, e.emoji
      FROM (SELECT DISTINCT message_id FROM reaction_positions) p CROSS JOIN overlay_members u
      JOIN overlay_emoji e ON e.n=u.n % ${emojis.length} WHERE u.n<${reactors}
      ORDER BY p.message_id, u.n;
    INSERT INTO message_reaction_counts (organization_id,message_id,emoji,count)
      SELECT organization_id,message_id,emoji,count(*) FROM message_reactions
      WHERE organization_id='${org}' AND message_id IN (SELECT message_id FROM reaction_positions)
      GROUP BY organization_id,message_id,emoji;
    DO $$ BEGIN
      IF EXISTS (
        SELECT p.message_id
        FROM (SELECT DISTINCT message_id FROM reaction_positions) p
        LEFT JOIN message_reaction_counts c ON c.organization_id='${org}' AND c.message_id=p.message_id
        GROUP BY p.message_id
        HAVING count(c.emoji)<>${emojis.length} OR min(c.count)<>${reactors / emojis.length}
          OR max(c.count)<>${reactors / emojis.length}
      ) THEN RAISE EXCEPTION 'Incorrect reactor fixture'; END IF;
    END $$;`}`}
    UPDATE channel_message_sequences SET seq=${tail} WHERE organization_id='${org}' AND channel_id='${id}';
    ${arm === 'B' ? `SELECT md5(concat_ws('|', s.seq,
      string_agg(concat_ws('/', m.seq, m.id, m.client_message_id, u.email, m.body), ',' ORDER BY m.seq)))
    FROM channel_message_sequences s
    JOIN messages m USING (organization_id, channel_id)
    JOIN overlay_members u ON u.id=m.sender
    WHERE s.organization_id='${org}' AND s.channel_id='${id}' AND m.seq>${first}
    GROUP BY s.seq;` : `SELECT md5(string_agg(concat_ws('/', p.seq, p.kind, p.client_id,
      l.operation_id, l.message_id, l.emoji, l.present, m.deleted, m.reactions_version, c.id, c.body), ',' ORDER BY p.seq))
    FROM overlay_positions p LEFT JOIN channel_log l ON l.organization_id='${org}' AND l.channel_id='${id}' AND l.event_seq=p.seq
    LEFT JOIN messages c ON c.organization_id='${org}' AND c.channel_id='${id}' AND c.seq=p.seq
    LEFT JOIN messages m ON m.organization_id='${org}' AND m.channel_id='${id}' AND m.id=l.message_id;`}
    ${arm === 'A' && !deleted ? `SELECT count(*) || '|' || md5(string_agg(concat_ws('/', message_id, emoji, count, members), ',' ORDER BY message_id, emoji))
      FROM (SELECT r.message_id, r.emoji, count(*) AS count, md5(string_agg(u.email, ',' ORDER BY u.email)) AS members
        FROM message_reactions r JOIN overlay_members u ON u.id=r.member_id WHERE r.organization_id='${org}'
        AND r.message_id IN (SELECT message_id FROM reaction_positions) GROUP BY r.message_id,r.emoji) r;` : ''}
    COMMIT;`;
}
