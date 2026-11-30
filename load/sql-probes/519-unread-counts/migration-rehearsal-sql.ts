export const transaction = (sql: string, readOnly = false) => `BEGIN${readOnly ? ' READ ONLY' : ''};\n${sql}\nCOMMIT;\n`;

export const countsCheck = `
SELECT json_build_object('organizations', count(*), 'mismatches', coalesce(sum(c.n), 0))
FROM organizations o
CROSS JOIN LATERAL (SELECT count(*) AS n FROM message_counts_check(o.organization_id)) c;
`;

export const inventory = `
SELECT json_build_object(
    'messages', (SELECT count(*) FROM messages),
    'counters', (SELECT count(*) FROM message_append_counts),
    'topics', (SELECT count(*) FROM topics)
);
`;

// Sample one Channel and Topic of Organization 1. Mirror the rollback test's nil
// key, stored scope total and ordinal reads, with live Messages as the reference.
export const forwardReads = `
WITH fixture AS (
    SELECT md5('org-1')::uuid AS org, md5('chan-1-1')::uuid AS channel,
        md5('topic-1-1-0')::uuid AS topic, md5('user-1-2')::uuid AS member,
        '00000000-0000-0000-0000-000000000000'::uuid AS nil
)
SELECT json_build_object(
    'nilCounterRows', (SELECT count(*) FROM message_append_counts k
        WHERE (k.organization_id, k.channel_id, k.member_id) = (f.org, f.channel, f.nil)),
    'storedMain', s.main_appended, 'mainOrdinal', m.ordinal, 'mainOwnOrdinal', m.own_ordinal,
    'storedTopic', t.scope_appended, 'topicOrdinal', p.ordinal, 'topicOwnOrdinal', p.own_ordinal,
    'liveMain', live.main, 'liveOwnMain', live.own_main, 'liveTopic', live.topic, 'liveOwnTopic', live.own_topic
)
FROM fixture f
JOIN channel_message_sequences s ON (s.organization_id, s.channel_id) = (f.org, f.channel)
JOIN topics t ON (t.organization_id, t.channel_id, t.id) = (f.org, f.channel, f.topic)
CROSS JOIN LATERAL message_count_ordinals(f.org, f.channel, f.nil, f.member, s.seq) m
CROSS JOIN LATERAL message_count_ordinals(f.org, f.channel, f.topic, f.member, s.seq) p
CROSS JOIN LATERAL (
    SELECT count(*) FILTER (WHERE topic_id IS NULL) AS main,
        count(*) FILTER (WHERE topic_id IS NULL AND sender = f.member) AS own_main,
        count(*) FILTER (WHERE topic_id = f.topic) AS topic,
        count(*) FILTER (WHERE topic_id = f.topic AND sender = f.member) AS own_topic
    FROM messages WHERE (organization_id, channel_id) = (f.org, f.channel) AND NOT deleted AND seq <= s.seq
) live;
`;

export function timedSql(sql: string, timeoutMs: number) {
  return `SET statement_timeout = ${timeoutMs};
SET lock_timeout = '5s';
SELECT pg_current_wal_lsn() AS start_lsn, clock_timestamp() AS start_time \\gset
${sql}
SELECT extract(epoch FROM clock_timestamp() - :'start_time'::timestamptz) AS seconds,
    pg_wal_lsn_diff(pg_current_wal_lsn(), :'start_lsn'::pg_lsn) AS wal_bytes \\gset
SELECT json_build_object('seconds', :seconds, 'walBytes', :wal_bytes, 'databaseBytes', pg_database_size(current_database()));
`;
}
