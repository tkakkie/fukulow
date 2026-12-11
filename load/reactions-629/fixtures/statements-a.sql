-- Arm A (915aff96d9dac0827c84564cf6183b28bedfc792)
-- Statement text from the pinned Rust SQL builders, in probe order.

WITH fukulow_context AS MATERIALIZED (SELECT set_config('fukulow.organization_id', $1::uuid::text, true) AS id) SELECT data.* FROM fukulow_context CROSS JOIN LATERAL (SELECT * FROM (WITH mention_page AS MATERIALIZED (WITH access AS MATERIALIZED (SELECT (SELECT visible FROM (SELECT u.id, u.membership_revision, EXISTS (SELECT 1 FROM channels c WHERE c.organization_id = $1 AND c.id = $4 AND ((c.kind='channel' AND c.visibility = 'public' AND u.role IN ('owner','admin','member')) OR (u.role IN ('owner','admin','member','guest') AND EXISTS (SELECT 1 FROM channel_members cm WHERE cm.organization_id = c.organization_id AND cm.channel_id = c.id AND cm.member_id = u.id AND cm.membership_revision = u.membership_revision AND (c.kind='channel' OR u.id IN(c.lower_member_id,c.higher_member_id)))))) AS visible FROM (SELECT id, membership_revision, role FROM users WHERE organization_id = $1 AND deactivated_at IS NULL AND id = $2 AND membership_revision = $3) u) visibility) AS visible) SELECT access.visible,m.* FROM access LEFT JOIN LATERAL (WITH candidates AS (
            (SELECT organization_id, channel_id, seq AS event_seq, 'create'::text AS kind,
                NULL::uuid AS message_id, NULL::uuid AS source_topic_id,
                NULL::uuid AS destination_topic_id, NULL::uuid AS operation_id,
                NULL::uuid AS actor_member_id, NULL::text AS emoji, NULL::boolean AS present
             FROM messages
             WHERE organization_id=$1 AND channel_id=$4 AND seq>$5 AND seq<=$6 AND access.visible
             ORDER BY seq LIMIT ($7+1))
            UNION ALL
            (SELECT organization_id, channel_id, event_seq, kind, message_id,
                source_topic_id, destination_topic_id, operation_id, sender, emoji, present
             FROM channel_log
             WHERE organization_id=$1 AND channel_id=$4 AND event_seq>$5 AND event_seq<=$6 AND access.visible
             ORDER BY event_seq LIMIT ($7+1))
            ORDER BY event_seq LIMIT ($7+1)
        ), log_page AS MATERIALIZED (
            SELECT *, lead(event_seq) OVER (ORDER BY event_seq) = event_seq AS duplicate
            FROM candidates ORDER BY event_seq LIMIT $7
        ), targets AS MATERIALIZED (
            SELECT DISTINCT message_id AS id, channel_id FROM log_page WHERE kind='reaction'
        ), reaction_counts AS MATERIALIZED (
            SELECT message_id, array_agg(emoji ORDER BY emoji COLLATE "C") AS emojis,
                             array_agg(count ORDER BY emoji COLLATE "C") AS counts
         FROM message_reaction_counts batch_counts
         WHERE organization_id=$1 AND message_id=ANY(ARRAY(SELECT id FROM targets))
         GROUP BY message_id
        ), reaction_states AS MATERIALIZED (
            SELECT t.id, m.reactions_version, m.deleted,
                CASE WHEN summary.message_id IS NULL THEN ARRAY[]::text[] ELSE summary.emojis END AS emojis,
                CASE WHEN summary.message_id IS NULL THEN ARRAY[]::bigint[] ELSE summary.counts END AS counts
            FROM targets t
            -- Targets are unique by id in this single Channel. Counts group only
            -- those ids, so FULL JOIN keeps exactly one row per target and rules out nested loops.
            FULL JOIN reaction_counts summary ON summary.message_id=t.id
            CROSS JOIN LATERAL (
                SELECT reactions_version, deleted FROM messages
                WHERE organization_id=$1 AND id=t.id AND channel_id=t.channel_id OFFSET 0
            ) m
        )
        SELECT l.event_seq,l.duplicate,l.kind,l.message_id,l.source_topic_id,l.destination_topic_id,l.operation_id,
            l.actor_member_id,l.emoji,l.present,l.channel_id AS log_channel_id,
            m.reactions_version AS state_reactions_version,m.id,m.channel_id,m.seq,m.version,m.deleted,m.client_message_id,m.sender,m.body,m.topic_id,
            m.reply_to_id AS reply_to,m.reply_root_id,
            to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
            to_char(m.edited_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS edited_at,
            s.reactions_version AS current_reactions_version, s.deleted AS reaction_deleted,
            CASE WHEN l.kind='reaction' OR s.id IS NOT NULL THEN s.emojis
                 WHEN m.reactions_version > 0 AND NOT m.deleted
                 THEN COALESCE(fallback.emojis, ARRAY[]::text[]) END AS reaction_emojis,
            CASE WHEN l.kind='reaction' OR s.id IS NOT NULL THEN s.counts
                 WHEN m.reactions_version > 0 AND NOT m.deleted
                 THEN COALESCE(fallback.counts, ARRAY[]::bigint[]) END AS reaction_counts
        FROM log_page l LEFT JOIN LATERAL (
            SELECT * FROM messages
            WHERE organization_id=l.organization_id AND channel_id=l.channel_id AND seq=l.event_seq AND l.kind='create'
            UNION ALL
            SELECT * FROM messages mutation_message
            WHERE organization_id=l.organization_id AND channel_id=l.channel_id AND id=l.message_id
                AND l.kind IN ('edit','delete')
            OFFSET 0
        ) m ON true
        FULL JOIN reaction_states s ON s.id=CASE WHEN l.kind='reaction' THEN l.message_id ELSE m.id END
        CROSS JOIN LATERAL (SELECT array_agg(emoji ORDER BY emoji COLLATE "C") AS emojis,
                             array_agg(count ORDER BY emoji COLLATE "C") AS counts
        FROM (SELECT emoji, count FROM message_reaction_counts
              WHERE s.id IS NULL AND m.reactions_version > 0 AND NOT m.deleted
                AND organization_id=$1 AND message_id=m.id OFFSET 0) counts) fallback
        ORDER BY l.event_seq) m ON true ORDER BY m.event_seq) SELECT p.*, (SELECT history_generation FROM organizations WHERE organization_id=$1) AS history_generation, COALESCE(ms.mentions,'[]'::jsonb)::text AS mentions FROM mention_page p LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('member_id',mm.member_id,'name',u.name) ORDER BY mm.member_id) AS mentions FROM (SELECT organization_id,member_id FROM message_mentions WHERE organization_id=$1 AND channel_id=p.channel_id AND message_id=p.id AND NOT p.deleted OFFSET 0) mm CROSS JOIN LATERAL (SELECT name FROM (SELECT organization_id,id,name FROM users WHERE organization_id=$1) identity WHERE identity.organization_id=mm.organization_id AND identity.id=mm.member_id OFFSET 0) u) ms ON true ORDER BY p.event_seq) scoped WHERE fukulow_context.id IS NOT NULL OFFSET 0) data ORDER BY event_seq;

SELECT s.account_id, u.id, u.name, u.role, o.name, u.membership_revision FROM account_sessions s LEFT JOIN users u ON u.account_id = s.account_id AND u.organization_id = $2 AND u.deactivated_at IS NULL LEFT JOIN organizations o ON o.organization_id = u.organization_id WHERE s.token_hash = $1 AND s.expires_at > now();

WITH fukulow_context AS MATERIALIZED (SELECT set_config('fukulow.organization_id', $1::uuid::text, true) AS id) SELECT data.* FROM fukulow_context CROSS JOIN LATERAL (SELECT * FROM (SELECT visible FROM (SELECT u.id, u.membership_revision, EXISTS (SELECT 1 FROM channels c WHERE c.organization_id = $1 AND c.id = $4 AND ((c.kind='channel' AND c.visibility = 'public' AND u.role IN ('owner','admin','member')) OR (u.role IN ('owner','admin','member','guest') AND EXISTS (SELECT 1 FROM channel_members cm WHERE cm.organization_id = c.organization_id AND cm.channel_id = c.id AND cm.member_id = u.id AND cm.membership_revision = u.membership_revision AND (c.kind='channel' OR u.id IN(c.lower_member_id,c.higher_member_id)))))) AS visible FROM (SELECT id, membership_revision, role FROM users WHERE organization_id = $1 AND deactivated_at IS NULL AND id = $2 AND membership_revision = $3) u) visibility) scoped WHERE fukulow_context.id IS NOT NULL OFFSET 0) data;

WITH fukulow_context AS MATERIALIZED (SELECT set_config('fukulow.organization_id', $1::uuid::text, true) AS id) SELECT data.* FROM fukulow_context CROSS JOIN LATERAL (SELECT * FROM (WITH timeout AS MATERIALIZED (SELECT set_config('lock_timeout', '10s', true), set_config('transaction_timeout', '8s', true)) SELECT pg_advisory_xact_lock_shared(hashtextextended($1::uuid::text || '/' || $2::uuid::text, 135)) FROM timeout) scoped WHERE fukulow_context.id IS NOT NULL OFFSET 0) data;

SELECT seq FROM channel_message_sequences WHERE organization_id = $1 AND channel_id = $2;

WITH fukulow_context AS MATERIALIZED (SELECT set_config('fukulow.organization_id', $1::uuid::text, true) AS id) SELECT data.* FROM fukulow_context CROSS JOIN LATERAL (SELECT * FROM (SELECT (SELECT visible FROM (SELECT u.id, u.membership_revision, EXISTS (SELECT 1 FROM channels c WHERE c.organization_id = $1 AND c.id = $4 AND ((c.kind='channel' AND c.visibility = 'public' AND u.role IN ('owner','admin','member')) OR (u.role IN ('owner','admin','member','guest') AND EXISTS (SELECT 1 FROM channel_members cm WHERE cm.organization_id = c.organization_id AND cm.channel_id = c.id AND cm.member_id = u.id AND cm.membership_revision = u.membership_revision AND (c.kind='channel' OR u.id IN(c.lower_member_id,c.higher_member_id)))))) AS visible FROM (SELECT id, membership_revision, role FROM users WHERE organization_id = $1 AND deactivated_at IS NULL AND id = $2 AND membership_revision = $3) u) visibility) AS visible, (SELECT history_generation FROM organizations WHERE organization_id=$1) AS history_generation) scoped WHERE fukulow_context.id IS NOT NULL OFFSET 0) data;

WITH fukulow_context AS MATERIALIZED (SELECT set_config('fukulow.organization_id', $1::uuid::text, true) AS id) SELECT data.* FROM fukulow_context CROSS JOIN LATERAL (SELECT * FROM (SELECT COALESCE((c.kind='channel' AND c.visibility='public' AND u.role IN ('owner','admin','member')) OR (u.role IN ('owner','admin','member','guest') AND cm.grant_id IS NOT NULL AND (c.kind='channel' OR u.id IN(c.lower_member_id,c.higher_member_id))), false),
        CASE WHEN c.visibility='public' AND u.role IN ('owner','admin','member') THEN NULL ELSE cm.grant_id END, u.id IS NOT NULL, r.n
        FROM unnest($2::uuid[], $3::bigint[], $4::uuid[]) WITH ORDINALITY r(member_id,revision,channel_id,n)
        LEFT JOIN LATERAL (SELECT id, membership_revision, role FROM users WHERE organization_id = $1 AND deactivated_at IS NULL AND id = r.member_id AND membership_revision = r.revision OFFSET 0) u ON true
        LEFT JOIN channels c ON c.organization_id=$1 AND c.id=r.channel_id AND u.id IS NOT NULL
        LEFT JOIN LATERAL (SELECT grant_id FROM channel_members WHERE organization_id=$1 AND channel_id=r.channel_id AND member_id=r.member_id AND membership_revision=r.revision AND u.id IS NOT NULL AND c.id IS NOT NULL OFFSET 0) cm ON true
        ORDER BY r.n) scoped WHERE fukulow_context.id IS NOT NULL OFFSET 0) data ORDER BY n;

WITH fukulow_context AS MATERIALIZED (SELECT set_config('fukulow.organization_id', $1::uuid::text, true) AS id) SELECT data.* FROM fukulow_context CROSS JOIN LATERAL (SELECT * FROM (WITH mention_page AS MATERIALIZED (WITH candidates AS (
            (SELECT organization_id, channel_id, seq AS event_seq, 'create'::text AS kind,
                NULL::uuid AS message_id, NULL::uuid AS source_topic_id,
                NULL::uuid AS destination_topic_id, NULL::uuid AS operation_id,
                NULL::uuid AS actor_member_id, NULL::text AS emoji, NULL::boolean AS present
             FROM messages
             WHERE organization_id=$1 AND channel_id=$2 AND seq>$3 AND seq<=$4
             ORDER BY seq LIMIT ($5+1))
            UNION ALL
            (SELECT organization_id, channel_id, event_seq, kind, message_id,
                source_topic_id, destination_topic_id, operation_id, sender, emoji, present
             FROM channel_log
             WHERE organization_id=$1 AND channel_id=$2 AND event_seq>$3 AND event_seq<=$4
             ORDER BY event_seq LIMIT ($5+1))
            ORDER BY event_seq LIMIT ($5+1)
        ), log_page AS MATERIALIZED (
            SELECT *, lead(event_seq) OVER (ORDER BY event_seq) = event_seq AS duplicate
            FROM candidates ORDER BY event_seq LIMIT $5
        ), targets AS MATERIALIZED (
            SELECT DISTINCT message_id AS id, channel_id FROM log_page WHERE kind='reaction'
        ), reaction_counts AS MATERIALIZED (
            SELECT message_id, array_agg(emoji ORDER BY emoji COLLATE "C") AS emojis,
                             array_agg(count ORDER BY emoji COLLATE "C") AS counts
         FROM message_reaction_counts batch_counts
         WHERE organization_id=$1 AND message_id=ANY(ARRAY(SELECT id FROM targets))
         GROUP BY message_id
        ), reaction_states AS MATERIALIZED (
            SELECT t.id, m.reactions_version, m.deleted,
                CASE WHEN summary.message_id IS NULL THEN ARRAY[]::text[] ELSE summary.emojis END AS emojis,
                CASE WHEN summary.message_id IS NULL THEN ARRAY[]::bigint[] ELSE summary.counts END AS counts
            FROM targets t
            -- Targets are unique by id in this single Channel. Counts group only
            -- those ids, so FULL JOIN keeps exactly one row per target and rules out nested loops.
            FULL JOIN reaction_counts summary ON summary.message_id=t.id
            CROSS JOIN LATERAL (
                SELECT reactions_version, deleted FROM messages
                WHERE organization_id=$1 AND id=t.id AND channel_id=t.channel_id OFFSET 0
            ) m
        )
        SELECT l.event_seq,l.duplicate,l.kind,l.message_id,l.source_topic_id,l.destination_topic_id,l.operation_id,
            l.actor_member_id,l.emoji,l.present,l.channel_id AS log_channel_id,
            m.reactions_version AS state_reactions_version,m.id,m.channel_id,m.seq,m.version,m.deleted,m.client_message_id,m.sender,m.body,m.topic_id,
            m.reply_to_id AS reply_to,m.reply_root_id,
            to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
            to_char(m.edited_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS edited_at,
            s.reactions_version AS current_reactions_version, s.deleted AS reaction_deleted,
            CASE WHEN l.kind='reaction' OR s.id IS NOT NULL THEN s.emojis
                 WHEN m.reactions_version > 0 AND NOT m.deleted
                 THEN COALESCE(fallback.emojis, ARRAY[]::text[]) END AS reaction_emojis,
            CASE WHEN l.kind='reaction' OR s.id IS NOT NULL THEN s.counts
                 WHEN m.reactions_version > 0 AND NOT m.deleted
                 THEN COALESCE(fallback.counts, ARRAY[]::bigint[]) END AS reaction_counts
        FROM log_page l LEFT JOIN LATERAL (
            SELECT * FROM messages
            WHERE organization_id=l.organization_id AND channel_id=l.channel_id AND seq=l.event_seq AND l.kind='create'
            UNION ALL
            SELECT * FROM messages mutation_message
            WHERE organization_id=l.organization_id AND channel_id=l.channel_id AND id=l.message_id
                AND l.kind IN ('edit','delete')
            OFFSET 0
        ) m ON true
        FULL JOIN reaction_states s ON s.id=CASE WHEN l.kind='reaction' THEN l.message_id ELSE m.id END
        CROSS JOIN LATERAL (SELECT array_agg(emoji ORDER BY emoji COLLATE "C") AS emojis,
                             array_agg(count ORDER BY emoji COLLATE "C") AS counts
        FROM (SELECT emoji, count FROM message_reaction_counts
              WHERE s.id IS NULL AND m.reactions_version > 0 AND NOT m.deleted
                AND organization_id=$1 AND message_id=m.id OFFSET 0) counts) fallback
        ORDER BY l.event_seq) SELECT p.*, (SELECT history_generation FROM organizations WHERE organization_id=$1) AS history_generation, COALESCE(ms.mentions,'[]'::jsonb)::text AS mentions FROM mention_page p LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('member_id',mm.member_id,'name',u.name) ORDER BY mm.member_id) AS mentions FROM (SELECT organization_id,member_id FROM message_mentions WHERE organization_id=$1 AND channel_id=p.channel_id AND message_id=p.id AND NOT p.deleted OFFSET 0) mm CROSS JOIN LATERAL (SELECT name FROM (SELECT organization_id,id,name FROM users WHERE organization_id=$1) identity WHERE identity.organization_id=mm.organization_id AND identity.id=mm.member_id OFFSET 0) u) ms ON true ORDER BY p.event_seq) scoped WHERE fukulow_context.id IS NOT NULL OFFSET 0) data ORDER BY event_seq;

WITH fukulow_context AS MATERIALIZED (SELECT set_config('fukulow.organization_id', $1::uuid::text, true) AS id) SELECT data.* FROM fukulow_context CROSS JOIN LATERAL (SELECT * FROM (SELECT v.id,v.membership_revision,v.visible FROM UNNEST($3::uuid[], $4::bigint[]) candidate(id,revision) CROSS JOIN LATERAL (SELECT u.id, u.membership_revision, EXISTS (SELECT 1 FROM channels c WHERE c.organization_id = $1 AND c.id = $2 AND ((c.kind='channel' AND c.visibility = 'public' AND u.role IN ('owner','admin','member')) OR (u.role IN ('owner','admin','member','guest') AND EXISTS (SELECT 1 FROM channel_members cm WHERE cm.organization_id = c.organization_id AND cm.channel_id = c.id AND cm.member_id = u.id AND cm.membership_revision = u.membership_revision AND (c.kind='channel' OR u.id IN(c.lower_member_id,c.higher_member_id)))))) AS visible FROM (SELECT id, membership_revision, role FROM users WHERE organization_id = $1 AND deactivated_at IS NULL AND id = candidate.id AND membership_revision = candidate.revision) u OFFSET 0) v) scoped WHERE fukulow_context.id IS NOT NULL OFFSET 0) data;

SELECT public.fukulow_receipt_discovery_organizations($1);

WITH fukulow_context AS MATERIALIZED (
    SELECT set_config('fukulow.organization_id', $1::uuid::text, true) AS id,
           set_config('transaction_timeout', $3, true) AS timeout
)
SELECT data.expired FROM fukulow_context CROSS JOIN LATERAL (
    SELECT COALESCE((
        SELECT created_at FROM operation_receipts
        WHERE organization_id=$1
        ORDER BY created_at LIMIT 1
    ) <= now() - $2::interval, false) AS expired
    WHERE fukulow_context.id IS NOT NULL OFFSET 0
) data;

WITH expired AS MATERIALIZED (SELECT ctid FROM operation_receipts WHERE organization_id=$1 AND created_at <= now() - $2::interval ORDER BY created_at, actor, operation_id LIMIT 1000 FOR UPDATE SKIP LOCKED) DELETE FROM operation_receipts r WHERE r.organization_id=$1 AND r.ctid = ANY(ARRAY(SELECT ctid FROM expired)) AND EXISTS (SELECT 1 FROM expired);
