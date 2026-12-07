-- Churn Sends across the 200 Send Channels at 50/s with all indexes present.
SET session_replication_role = replica;
WITH sent AS (
  INSERT INTO messages (organization_id, id, channel_id, seq, sender, client_message_id, body, created_at, version, send_digest)
  SELECT '00000000-0000-4000-8000-000000000001',
         ('00000000-0000-4000-8000-' || lpad(to_hex(5000000 + i), 12, '0'))::uuid, ch.id,
         (i - 1) / 200 + 1, ('00000000-0000-4000-8000-' || lpad(to_hex(1101 + (i % 4)), 12, '0'))::uuid,
         gen_random_uuid(), repro_body(5000000 + i),
         timestamptz '2026-12-01 07:00:00+00' + i * interval '20 ms', (i - 1) / 200 + 1, sha256(i::text::bytea)
  FROM generate_series(:lo, :hi) i JOIN repro_channels ch ON ch.n = 1001 + (i % 200)
  ORDER BY i
  RETURNING organization_id, channel_id, created_at, id, body)
INSERT INTO message_search_terms (organization_id, channel_id, term, created_at, message_id)
SELECT s.organization_id, s.channel_id, term, s.created_at, s.id
FROM sent s CROSS JOIN LATERAL fukulow_search_terms(s.body) AS terms(term);
