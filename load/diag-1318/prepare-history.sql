BEGIN;
-- W1 contains synthetic Creates (including pre-deleted Messages), with no mutations.
DO $$ BEGIN
  IF EXISTS (SELECT FROM channel_log) OR EXISTS (
    SELECT FROM messages m
    LEFT JOIN channels c ON (c.organization_id, c.id) = (m.organization_id, m.channel_id)
    LEFT JOIN users u ON (u.organization_id, u.id) = (m.organization_id, m.sender)
    WHERE c.id IS NULL OR u.id IS NULL OR m.topic_id IS NOT NULL OR m.reply_to_id IS NOT NULL
      OR m.reply_root_id IS NOT NULL OR m.seq <> m.version
  ) THEN RAISE EXCEPTION 'unexpected W1 history'; END IF;
END $$;

-- A tie keeps its Message UUID, timestamps, body and deleted flag.
SET LOCAL session_replication_role = replica;
WITH compact AS (
  SELECT organization_id, id, seq,
    row_number() OVER (PARTITION BY organization_id, channel_id ORDER BY seq) AS position
  FROM messages
)
UPDATE messages m SET seq = p.position, version = p.position
FROM compact p WHERE (m.organization_id, m.id) = (p.organization_id, p.id) AND p.seq <> p.position;
SET LOCAL session_replication_role = origin;

INSERT INTO channel_message_sequences (organization_id, channel_id, seq)
SELECT organization_id, channel_id, max(seq) FROM messages GROUP BY 1, 2
ON CONFLICT (organization_id, channel_id) DO UPDATE SET seq = EXCLUDED.seq;

-- Same cutover identity as the Unread migration. The synthetic deleted rows start outside live totals.
INSERT INTO message_append_counts (organization_id, channel_id, scope_id, member_id, appended)
SELECT organization_id, channel_id, '00000000-0000-0000-0000-000000000000'::uuid, v.member_id, count(*)
FROM messages m CROSS JOIN LATERAL (VALUES ('00000000-0000-0000-0000-000000000000'::uuid), (m.sender)) v(member_id)
WHERE NOT m.deleted GROUP BY 1, 2, 3, 4;

-- W1 loaded Members and Channels with grant triggers disabled. Use the access
-- cutover baseline. The ordinal trigger reads the rebuilt append totals.
INSERT INTO channel_read_positions (organization_id, channel_id, member_id, membership_revision, initial_seq, read_seq)
SELECT c.organization_id, c.id, u.id, u.membership_revision, COALESCE(s.seq, 0), COALESCE(s.seq, 0)
FROM channels c JOIN users u ON u.organization_id = c.organization_id AND u.deactivated_at IS NULL
LEFT JOIN channel_message_sequences s ON (s.organization_id, s.channel_id) = (c.organization_id, c.id)
WHERE (c.visibility = 'public' AND u.role <> 'guest') OR EXISTS (
  SELECT FROM channel_members cm WHERE (cm.organization_id, cm.channel_id, cm.member_id, cm.membership_revision)
    = (c.organization_id, c.id, u.id, u.membership_revision)
);

DO $$ BEGIN
  IF EXISTS (SELECT FROM organizations o CROSS JOIN LATERAL message_counts_check(o.organization_id)) THEN
    RAISE EXCEPTION 'W1 Unread totals mismatch';
  END IF;
END $$;
COMMIT;
