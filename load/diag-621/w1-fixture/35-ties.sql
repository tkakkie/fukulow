-- Exactness fixtures: 60 Messages sharing one created_at across 6 Channels (ties broken by message id),
-- every 7th one soft-deleted, plus 30 one-hour-old ties mixing in- and out-of-scope Channels.
SET session_replication_role = replica;
WITH sent AS (
  INSERT INTO messages (organization_id, id, channel_id, seq, sender, client_message_id, body, created_at, version, send_digest, deleted)
  SELECT '00000000-0000-4000-8000-000000000001', gen_random_uuid(), ch.id, 100000 + k, '00000000-0000-4000-8000-00000000044d',
         gen_random_uuid(), 'tie開発 API 確認 ' || k,
         CASE WHEN k <= 60 THEN timestamptz '2026-12-01 07:30:00+00' ELSE timestamptz '2026-12-01 06:00:00+00' END,
         100000 + k, sha256(('tie' || k)::bytea), k % 7 = 0
  FROM generate_series(1, 90) k
  JOIN repro_channels ch ON ch.n = (ARRAY[1001, 1002, 1003, 0, 2, 5, 1, 3])[1 + k % CASE WHEN k <= 60 THEN 6 ELSE 8 END]
  RETURNING organization_id, channel_id, created_at, id, body, deleted)
INSERT INTO message_search_terms (organization_id, channel_id, term, created_at, message_id)
SELECT s.organization_id, s.channel_id, term, s.created_at, s.id
FROM sent s CROSS JOIN LATERAL fukulow_search_terms(s.body) AS terms(term);
