SET session_replication_role = replica;
INSERT INTO message_search_terms (organization_id, channel_id, term, created_at, message_id)
SELECT m.organization_id, m.channel_id, t.term, m.created_at, m.id
FROM stage_w_term_zones z JOIN messages m USING (organization_id, id)
CROSS JOIN LATERAL fukulow_search_terms(m.body) AS t(term)
WHERE z.zone = :zone
ORDER BY m.created_at, m.id, m.organization_id, t.term COLLATE pg_catalog."C";
\echo :ROW_COUNT
