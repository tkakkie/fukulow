-- W0 base: 400,000 Messages in the 40 base Channels (20% in Channel 0, rest uniform),
-- created over the 90 days before 2026-11-15, inserted in id order (time-random heap order like seed COPY).
-- 0.5% are soft-deleted (deleted = true, terms kept, as product Delete does).
SET session_replication_role = replica;
INSERT INTO messages (organization_id, id, channel_id, seq, sender, client_message_id, body, created_at, version, send_digest, deleted)
SELECT '00000000-0000-4000-8000-000000000001', g.id, ch.id,
       row_number() OVER (PARTITION BY ch.id ORDER BY i), sender, gen_random_uuid(), repro_body(i),
       timestamptz '2026-11-15 00:00:00+00' - (repro_draw(i, 5) * interval '90 days'),
       row_number() OVER (PARTITION BY ch.id ORDER BY i), sha256(i::text::bytea), i % 200 = 7
FROM (
  SELECT i, ('00000000-0000-4000-8000-' || lpad(to_hex(1000000 + i), 12, '0'))::uuid AS id,
         CASE WHEN repro_draw(i, 6) < .2 THEN 0 ELSE floor(repro_draw(i, 7) * 40)::int END AS c,
         ('00000000-0000-4000-8000-' || lpad(to_hex(1101 + (i % 5)), 12, '0'))::uuid AS sender
  FROM generate_series(1, :base_rows) i
) g JOIN repro_channels ch ON ch.n = g.c
ORDER BY i;
-- One other-Organization Message sharing terms.
INSERT INTO messages (organization_id, id, channel_id, seq, sender, client_message_id, body, version, send_digest)
VALUES ('00000000-0000-4000-8000-000000000002', gen_random_uuid(), '00000000-0000-4000-8000-00000000ffff', 1,
        '00000000-0000-4000-8000-00000000044d', gen_random_uuid(), repro_body(211), 1, sha256('x'::bytea));
