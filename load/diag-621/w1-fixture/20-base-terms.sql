-- Backfill in eight parallel sessions while the two term indexes are absent.
SET session_replication_role = replica;
INSERT INTO message_search_terms (organization_id, channel_id, term, created_at, message_id)
SELECT m.organization_id, m.channel_id, term, m.created_at, m.id
FROM messages m CROSS JOIN LATERAL fukulow_search_terms(m.body) AS terms(term)
WHERE NOT m.deleted AND abs(hashtext(m.id::text)) % 8 = :partition;
