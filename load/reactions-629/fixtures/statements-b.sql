-- Arm B (ae1cb3b3f2738da94af3b231c89f81175bb95e45)
-- Statement text from the pinned Rust SQL builders, in probe order.

WITH fukulow_context AS MATERIALIZED (SELECT set_config('fukulow.organization_id', $1::uuid::text, true) AS id) SELECT data.* FROM fukulow_context CROSS JOIN LATERAL (SELECT * FROM (WITH mention_page AS MATERIALIZED (WITH access AS MATERIALIZED (SELECT (SELECT visible FROM (SELECT u.id, u.membership_revision, EXISTS (SELECT 1 FROM channels c WHERE c.organization_id = $1 AND c.id = $4 AND ((c.kind='channel' AND c.visibility = 'public' AND u.role IN ('owner','admin','member')) OR (u.role IN ('owner','admin','member','guest') AND EXISTS (SELECT 1 FROM channel_members cm WHERE cm.organization_id = c.organization_id AND cm.channel_id = c.id AND cm.member_id = u.id AND cm.membership_revision = u.membership_revision AND (c.kind='channel' OR u.id IN(c.lower_member_id,c.higher_member_id)))))) AS visible FROM (SELECT id, membership_revision, role FROM users WHERE organization_id = $1 AND deactivated_at IS NULL AND id = $2 AND membership_revision = $3) u) visibility) AS visible) SELECT access.visible,m.* FROM access LEFT JOIN LATERAL (WITH log_page AS MATERIALIZED (
            SELECT organization_id, channel_id, event_seq, kind, message_id, source_topic_id, destination_topic_id, operation_id FROM channel_log
            WHERE organization_id=$1 AND channel_id=$4 AND event_seq>$5 AND event_seq<=$6 AND access.visible
            ORDER BY event_seq LIMIT $7
        )
        SELECT l.event_seq,l.kind,l.message_id,l.source_topic_id,l.destination_topic_id,l.operation_id,
            l.channel_id AS log_channel_id,m.id,m.channel_id,m.seq,m.version,m.deleted,m.client_message_id,m.sender,m.body,m.topic_id,
            m.reply_to_id AS reply_to,m.reply_root_id,
            to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
        FROM log_page l LEFT JOIN LATERAL (
            SELECT * FROM messages
            WHERE organization_id=l.organization_id AND channel_id=l.channel_id AND id=l.message_id AND l.kind='create'
            OFFSET 0
        ) m ON true
        ORDER BY l.event_seq) m ON true ORDER BY m.event_seq), mention_sets AS (SELECT mm.message_id, jsonb_agg(jsonb_build_object('member_id',mm.member_id,'name',u.name) ORDER BY mm.member_id) AS mentions FROM mention_page p JOIN message_mentions mm ON mm.organization_id=$1 AND mm.channel_id=p.channel_id AND mm.message_id=p.id AND NOT p.deleted JOIN (SELECT organization_id,id,name FROM users WHERE organization_id=$1) u ON u.organization_id=mm.organization_id AND u.id=mm.member_id GROUP BY mm.message_id) SELECT p.*, (SELECT history_generation FROM organizations WHERE organization_id=$1) AS history_generation, COALESCE(ms.mentions,'[]'::jsonb)::text AS mentions FROM mention_page p LEFT JOIN mention_sets ms ON ms.message_id=p.id ORDER BY p.event_seq) scoped WHERE fukulow_context.id IS NOT NULL OFFSET 0) data ORDER BY event_seq;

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

WITH fukulow_context AS MATERIALIZED (SELECT set_config('fukulow.organization_id', $1::uuid::text, true) AS id) SELECT data.* FROM fukulow_context CROSS JOIN LATERAL (SELECT * FROM (WITH mention_page AS MATERIALIZED (WITH log_page AS MATERIALIZED (
            SELECT organization_id, channel_id, event_seq, kind, message_id, source_topic_id, destination_topic_id, operation_id FROM channel_log
            WHERE organization_id=$1 AND channel_id=$2 AND event_seq>$3 AND event_seq<=$4
            ORDER BY event_seq LIMIT $5
        )
        SELECT l.event_seq,l.kind,l.message_id,l.source_topic_id,l.destination_topic_id,l.operation_id,
            l.channel_id AS log_channel_id,m.id,m.channel_id,m.seq,m.version,m.deleted,m.client_message_id,m.sender,m.body,m.topic_id,
            m.reply_to_id AS reply_to,m.reply_root_id,
            to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
        FROM log_page l LEFT JOIN LATERAL (
            SELECT * FROM messages
            WHERE organization_id=l.organization_id AND channel_id=l.channel_id AND id=l.message_id AND l.kind='create'
            OFFSET 0
        ) m ON true
        ORDER BY l.event_seq), mention_sets AS (SELECT mm.message_id, jsonb_agg(jsonb_build_object('member_id',mm.member_id,'name',u.name) ORDER BY mm.member_id) AS mentions FROM mention_page p JOIN message_mentions mm ON mm.organization_id=$1 AND mm.channel_id=p.channel_id AND mm.message_id=p.id AND NOT p.deleted JOIN (SELECT organization_id,id,name FROM users WHERE organization_id=$1) u ON u.organization_id=mm.organization_id AND u.id=mm.member_id GROUP BY mm.message_id) SELECT p.*, (SELECT history_generation FROM organizations WHERE organization_id=$1) AS history_generation, COALESCE(ms.mentions,'[]'::jsonb)::text AS mentions FROM mention_page p LEFT JOIN mention_sets ms ON ms.message_id=p.id ORDER BY p.event_seq) scoped WHERE fukulow_context.id IS NOT NULL OFFSET 0) data ORDER BY event_seq;

WITH fukulow_context AS MATERIALIZED (SELECT set_config('fukulow.organization_id', $1::uuid::text, true) AS id) SELECT data.* FROM fukulow_context CROSS JOIN LATERAL (SELECT * FROM (SELECT v.id,v.membership_revision,v.visible FROM UNNEST($3::uuid[], $4::bigint[]) candidate(id,revision) CROSS JOIN LATERAL (SELECT u.id, u.membership_revision, EXISTS (SELECT 1 FROM channels c WHERE c.organization_id = $1 AND c.id = $2 AND ((c.kind='channel' AND c.visibility = 'public' AND u.role IN ('owner','admin','member')) OR (u.role IN ('owner','admin','member','guest') AND EXISTS (SELECT 1 FROM channel_members cm WHERE cm.organization_id = c.organization_id AND cm.channel_id = c.id AND cm.member_id = u.id AND cm.membership_revision = u.membership_revision AND (c.kind='channel' OR u.id IN(c.lower_member_id,c.higher_member_id)))))) AS visible FROM (SELECT id, membership_revision, role FROM users WHERE organization_id = $1 AND deactivated_at IS NULL AND id = candidate.id AND membership_revision = candidate.revision) u OFFSET 0) v) scoped WHERE fukulow_context.id IS NOT NULL OFFSET 0) data;

SELECT public.fukulow_next_maintenance_organization($1);

WITH expired AS MATERIALIZED (SELECT actor, operation_id FROM operation_receipts WHERE organization_id=$1 AND created_at <= now() - $2::interval ORDER BY created_at, actor, operation_id LIMIT 1000 FOR UPDATE SKIP LOCKED) DELETE FROM operation_receipts r USING expired e WHERE r.organization_id=$1 AND r.actor=e.actor AND r.operation_id=e.operation_id;
