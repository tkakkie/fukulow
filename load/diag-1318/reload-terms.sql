SET session_replication_role = replica;
SET work_mem = '128MB';
INSERT INTO message_search_terms (organization_id, channel_id, term, created_at, message_id)
-- PostgreSQL evaluates the SELECT-list set-returning function after sorting the Messages.
SELECT m.organization_id, m.channel_id, unnest(ARRAY(
  SELECT t.term FROM fukulow_search_terms(m.body) AS t(term)
  ORDER BY t.term COLLATE pg_catalog."C"
)), m.created_at, m.id
FROM stage_w_term_zones z JOIN messages m USING (organization_id, id)
WHERE z.zone = :zone
ORDER BY m.created_at, m.id, m.organization_id;
\echo :ROW_COUNT
