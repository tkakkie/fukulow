CREATE OR REPLACE FUNCTION message_counts_check(o uuid)
RETURNS TABLE (kind text, channel_id uuid, scope_id uuid, member_id uuid, expected bigint, actual bigint)
LANGUAGE sql STABLE AS $$
WITH nil AS (SELECT '00000000-0000-0000-0000-000000000000'::uuid AS id),
changes AS (
    SELECT e.channel_id, e.scope_id, v.member_id, e.seq, e.delta
    FROM (
        SELECT m.channel_id, nil.id AS scope_id, m.sender, m.seq, 1 AS delta
        FROM messages m CROSS JOIN nil WHERE m.organization_id = o AND m.topic_id IS NULL AND NOT m.deleted
        UNION ALL
        SELECT m.channel_id, m.topic_id, m.sender, m.seq, 1
        FROM messages m WHERE m.organization_id = o AND m.topic_id IS NOT NULL AND NOT m.deleted
        UNION ALL
        SELECT c.channel_id, c.scope_id, c.sender, c.seq, -c.delta::integer
        FROM message_count_corrections c WHERE c.organization_id = o
    ) e CROSS JOIN LATERAL (VALUES (NULL::uuid), (e.sender)) v(member_id)
), expected_appended AS (
    SELECT e.channel_id, e.scope_id, COALESCE(e.member_id, nil.id) AS member_id, sum(e.delta) AS n
    FROM changes e CROSS JOIN nil GROUP BY 1, 2, 3
), stored_appended AS (
    SELECT k.channel_id, k.scope_id, k.member_id, k.appended
    FROM message_append_counts k WHERE k.organization_id = o
), positions AS (
    SELECT p.channel_id, nil.id AS scope_id, p.member_id, p.read_seq, p.read_ordinal, p.read_own_ordinal
    FROM channel_read_positions p CROSS JOIN nil WHERE p.organization_id = o
    UNION ALL
    SELECT p.channel_id, p.topic_id, p.member_id, p.read_seq, p.read_ordinal, p.read_own_ordinal
    FROM topic_read_positions p WHERE p.organization_id = o
    UNION ALL
    SELECT p.channel_id, t.id, p.member_id, p.initial_seq,
        COALESCE(st.total_ordinal, 0), COALESCE(so.own_ordinal, 0)
    FROM channel_read_positions p
    JOIN topics t ON t.organization_id = p.organization_id AND t.channel_id = p.channel_id
    LEFT JOIN topic_read_positions tr ON (tr.organization_id, tr.channel_id, tr.member_id, tr.topic_id)
        = (p.organization_id, p.channel_id, p.member_id, t.id)
    LEFT JOIN unread_snapshot_totals st ON (st.organization_id, st.channel_id, st.frontier, st.snapshot_id, st.topic_id)
        = (p.organization_id, p.channel_id, p.initial_seq, p.snapshot_id, t.id)
    LEFT JOIN unread_snapshot_own so ON p.snapshot_has_own
        AND (so.organization_id, so.channel_id, so.frontier, so.snapshot_id, so.topic_id, so.member_id)
        = (st.organization_id, st.channel_id, st.frontier, st.snapshot_id, st.topic_id, p.member_id)
    WHERE p.organization_id = o AND tr.member_id IS NULL
), points AS (
    SELECT e.channel_id, e.scope_id, e.member_id, e.seq, e.delta,
        NULL::uuid AS position_member, NULL::bigint AS actual
    FROM changes e
    UNION ALL
    -- NULL groups the scope total separately from every sender, including a nil sender.
    SELECT q.channel_id, q.scope_id, v.member_id, q.read_seq, 0, q.member_id, v.actual
    FROM positions q
    CROSS JOIN LATERAL (VALUES (NULL::uuid, q.read_ordinal), (q.member_id, q.read_own_ordinal)) v(member_id, actual)
), ordinals AS (
    -- RANGE includes every change at the position's sequence, including any correction.
    SELECT p.*, sum(p.delta) OVER (
        PARTITION BY p.channel_id, p.scope_id, p.member_id ORDER BY p.seq RANGE UNBOUNDED PRECEDING
    ) AS expected
    FROM points p
)
SELECT 'appended', channel_id, scope_id, member_id, COALESCE(e.n, 0), COALESCE(k.appended, 0)
FROM expected_appended e FULL JOIN stored_appended k USING (channel_id, scope_id, member_id)
WHERE COALESCE(e.n, 0) <> COALESCE(k.appended, 0)
UNION ALL
SELECT CASE WHEN r.member_id IS NULL THEN 'ordinal' ELSE 'own_ordinal' END,
    r.channel_id, r.scope_id, r.position_member, r.expected, r.actual
FROM ordinals r WHERE r.position_member IS NOT NULL AND r.expected <> r.actual
UNION ALL
SELECT 'mention', mm.channel_id, mm.message_id, mm.member_id, NULL, NULL
FROM message_mentions mm JOIN messages m ON m.organization_id = mm.organization_id AND m.id = mm.message_id
WHERE mm.organization_id = o
    AND (mm.seq, mm.topic_id, mm.counted) IS DISTINCT FROM (m.seq, m.topic_id, m.sender <> mm.member_id AND NOT m.deleted)
UNION ALL
-- Counts are bounded by the committed counter only if nothing lies above it.
SELECT 'above_counter', m.channel_id, m.id, m.sender, COALESCE(s.seq, 0), m.seq
FROM messages m LEFT JOIN channel_message_sequences s ON s.organization_id = m.organization_id AND s.channel_id = m.channel_id
WHERE m.organization_id = o AND m.seq > COALESCE(s.seq, 0)
UNION ALL
SELECT 'position_above_counter', q.channel_id, q.scope_id, q.member_id, COALESCE(s.seq, 0), q.read_seq
FROM positions q LEFT JOIN channel_message_sequences s ON s.organization_id = o AND s.channel_id = q.channel_id
WHERE q.read_seq > COALESCE(s.seq, 0)
UNION ALL
SELECT 'snapshot_total', t.channel_id, t.topic_id, nil.id, q.ordinal, t.total_ordinal
FROM unread_snapshot_totals t CROSS JOIN nil
CROSS JOIN LATERAL message_count_ordinals(o, t.channel_id, t.topic_id, nil.id, t.frontier) q
WHERE t.organization_id = o AND t.total_ordinal <> q.ordinal
UNION ALL
SELECT 'snapshot_own', t.channel_id, t.topic_id, t.member_id, q.own_ordinal, t.own_ordinal
FROM unread_snapshot_own t
CROSS JOIN LATERAL message_count_ordinals(o, t.channel_id, t.topic_id, t.member_id, t.frontier) q
WHERE t.organization_id = o AND t.own_ordinal <> q.own_ordinal
UNION ALL
SELECT 'snapshot_frontier', h.channel_id, h.snapshot_id, nil.id, COALESCE(s.seq, 0), h.frontier
FROM unread_snapshots h CROSS JOIN nil
LEFT JOIN channel_message_sequences s ON (s.organization_id, s.channel_id) = (o, h.channel_id)
WHERE h.organization_id = o AND h.frontier > COALESCE(s.seq, 0)
UNION ALL
SELECT 'snapshot_reference', p.channel_id, p.snapshot_id, p.member_id, 0, 1
FROM channel_read_positions p
LEFT JOIN unread_snapshots h ON (h.organization_id, h.channel_id, h.frontier, h.snapshot_id)
    = (p.organization_id, p.channel_id, p.initial_seq, p.snapshot_id)
WHERE p.organization_id = o AND p.snapshot_id IS NOT NULL AND (h.snapshot_id IS NULL OR h.retired_at IS NOT NULL
    OR p.snapshot_has_own IS DISTINCT FROM EXISTS (
        SELECT FROM unread_snapshot_own t WHERE (t.organization_id, t.channel_id, t.frontier, t.snapshot_id, t.member_id)
            = (p.organization_id, p.channel_id, p.initial_seq, p.snapshot_id, p.member_id)))
$$;
