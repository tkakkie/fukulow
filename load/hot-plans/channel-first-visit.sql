-- Apply after seed.sql, only for the channel-first-visit scenario.
BEGIN;

INSERT INTO accounts (id, email, password_hash)
SELECT md5('acct-a-deact-' || g)::uuid, 'deact' || g || '@a.invalid', 'x'
FROM generate_series(1, 20) g;
INSERT INTO users (organization_id, id, name, role, account_id, deactivated_at)
SELECT '00000000-0000-4000-8000-00000000000a', md5('user-a-deact-' || g)::uuid, 'Former Member ' || g,
       'member', md5('acct-a-deact-' || g)::uuid, timestamptz '2026-11-02'
FROM generate_series(1, 20) g;
INSERT INTO channels (organization_id, id, name, visibility)
VALUES ('00000000-0000-4000-8000-00000000000a', md5('chan-a-51')::uuid, 'channel-51', 'public');
INSERT INTO messages (organization_id, id, channel_id, seq, sender, client_message_id, body, topic_id, created_at)
SELECT '00000000-0000-4000-8000-00000000000a', md5('msg-a-51-' || s)::uuid, md5('chan-a-51')::uuid, s,
       md5('user-a-deact-' || (1 + s % 20))::uuid, md5('cmid-a-51-' || s)::uuid,
       'message body ' || s, NULL, timestamptz '2026-11-01' + s * interval '1 second'
FROM generate_series(1, 200) s;

INSERT INTO channel_message_sequences (organization_id, channel_id, seq)
SELECT organization_id, channel_id, max(seq) FROM messages
WHERE organization_id = '00000000-0000-4000-8000-00000000000a' AND channel_id = md5('chan-a-51')::uuid
GROUP BY organization_id, channel_id;

-- Match the shared seed's read position for the new Channel only.
UPDATE channel_read_positions p SET read_seq = greatest(p.initial_seq, s.seq - 100)
FROM channel_message_sequences s
WHERE s.organization_id = '00000000-0000-4000-8000-00000000000a' AND s.channel_id = md5('chan-a-51')::uuid
  AND s.organization_id = p.organization_id AND s.channel_id = p.channel_id;

COMMIT;
ANALYZE;
