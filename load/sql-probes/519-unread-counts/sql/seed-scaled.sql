-- One batch of Channels in one Organization. Match seed.sql's pre-A3 logical state.
INSERT INTO channels (organization_id, id, name, visibility)
SELECT :'org'::uuid, md5('chan-' || :org_number || '-' || c)::uuid, 'channel-' || c, 'public'
FROM generate_series(:first_channel, :last_channel) c;

INSERT INTO topics (organization_id, channel_id, id, name, first_seq, last_seq, message_count)
SELECT :'org'::uuid, md5('chan-' || :org_number || '-' || c)::uuid,
    md5('topic-' || :org_number || '-' || c || '-' || t)::uuid,
    'topic ' || t, first_seq, last_seq, message_count
FROM generate_series(:first_channel, :last_channel) c
CROSS JOIN (
    SELECT ((s - 1) / 10) % :topics AS t, min(s) AS first_seq, max(s) AS last_seq, count(*) AS message_count
    FROM generate_series(1, :messages_per_channel) s
    WHERE s % 10 < 7
    GROUP BY 1
) totals;

INSERT INTO messages (organization_id, id, channel_id, seq, sender, client_message_id, body, topic_id, created_at, deleted)
SELECT :'org'::uuid, md5('msg-' || :org_number || '-' || c || '-' || s)::uuid, channel_id, s,
    md5('user-' || :org_number || '-' || CASE WHEN s % :own_every = 0 THEN 2 ELSE 3 + s % :senders END)::uuid,
    md5('cmid-' || :org_number || '-' || c || '-' || s)::uuid, rpad('message body ' || s, :body_bytes, 'x'),
    CASE WHEN s % 10 < 7 THEN md5('topic-' || :org_number || '-' || c || '-' || (((s - 1) / 10) % :topics))::uuid END,
    timestamptz '2026-11-01' + s * interval '1 second', s % :delete_every = 0
FROM (
    SELECT c, md5('chan-' || :org_number || '-' || c)::uuid AS channel_id
    FROM generate_series(:first_channel, :last_channel) c
) channels CROSS JOIN generate_series(1, :messages_per_channel) s;

INSERT INTO channel_message_sequences (organization_id, channel_id, seq)
SELECT :'org'::uuid, md5('chan-' || :org_number || '-' || c)::uuid, :messages_per_channel
FROM generate_series(:first_channel, :last_channel) c
ON CONFLICT (organization_id, channel_id) DO UPDATE SET seq = excluded.seq;

INSERT INTO message_mentions (organization_id, member_id, channel_id, message_id)
SELECT :'org'::uuid, md5('user-' || :org_number || '-2')::uuid,
    md5('chan-' || :org_number || '-' || c)::uuid, md5('msg-' || :org_number || '-' || c || '-' || s)::uuid
FROM generate_series(:first_channel, :last_channel) c
CROSS JOIN generate_series(:mention_every, :messages_per_channel, :mention_every) s;
