-- #1303 local W1-like reproduction: Organization, Members, Channels and the body generator.
-- Run as the migration owner (superuser) after all server/migrations and deploy/db-grants.sql.
SET session_replication_role = replica; -- bulk synthetic load: skip triggers and FK checks

INSERT INTO accounts (id, email, password_hash)
SELECT ('00000000-0000-4000-8000-' || lpad(to_hex(1100 + n), 12, '0'))::uuid,
       'synthetic-' || n || '@example.invalid', 'measurement-only'
FROM generate_series(1, 5) n;

INSERT INTO organizations (organization_id, name) VALUES
  ('00000000-0000-4000-8000-000000000001', 'Synthetic Org 1'),
  ('00000000-0000-4000-8000-000000000002', 'Synthetic Org 2');

INSERT INTO users (organization_id, id, account_id, name, role)
SELECT '00000000-0000-4000-8000-000000000001',
       ('00000000-0000-4000-8000-' || lpad(to_hex(1100 + n), 12, '0'))::uuid,
       ('00000000-0000-4000-8000-' || lpad(to_hex(1100 + n), 12, '0'))::uuid,
       'Synthetic Member ' || n, CASE n WHEN 1 THEN 'owner' WHEN 3 THEN 'guest' ELSE 'member' END
FROM generate_series(1, 5) n;

-- 40 base Channels (scope: c % 2 = 0 OR c % 5 = 0 -> 24), 200 Send Channels (all in scope).
CREATE TABLE IF NOT EXISTS public.repro_channels (n int PRIMARY KEY, id uuid NOT NULL, in_scope boolean NOT NULL, base boolean NOT NULL);
INSERT INTO repro_channels
SELECT c, ('00000000-0000-4000-8000-' || lpad(to_hex(10100 + c), 12, '0'))::uuid, c % 2 = 0 OR c % 5 = 0, true
FROM generate_series(0, 39) c
UNION ALL
SELECT 1000 + n, ('00000000-0000-4000-8000-' || lpad(to_hex(20000 + n), 12, '0'))::uuid, true, false
FROM generate_series(1, 200) n;
INSERT INTO channels (organization_id, id, name, visibility)
SELECT '00000000-0000-4000-8000-000000000001', id, 'Synthetic Channel ' || n, CASE WHEN base AND n % 2 = 1 THEN 'private' ELSE 'public' END
FROM repro_channels;
-- One Channel in Org 2 so other-Organization rows exist in the same indexes.
INSERT INTO channels (organization_id, id, name, visibility)
VALUES ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-00000000ffff', 'Other Org', 'public');

CREATE TABLE IF NOT EXISTS public.repro_phrases (i int PRIMARY KEY, phrase text NOT NULL);
INSERT INTO repro_phrases VALUES
 (0,'本日の開発会議で検索の仕様を確認しました。'),(1,'チームの進捗と次の作業を共有します。'),
 (2,'お疲れさまです。レビューをお願いします。'),(3,'リリース前に動作を確認してください。'),
 (4,'資料を更新したので午後に相談しましょう。'),(5,'テスト環境でAPI応答とログを調べています。'),
 (6,'バックアップと復元の手順を整理します。'),(7,'東京と大阪の担当者に連絡しました。'),
 (8,'接続が切れた場合は再試行します。'),(9,'画面の表示とキーボード操作を改善しました。'),
 (10,'ProjectAlpha42 の設定とbuildStatusを確認。'),(11,'ご質問ありがとうございます。明日までに回答します。'),
 (12,'スケジュールと優先度はこのトピックで相談します。'),(13,'配送処理の負荷を測定しています。'),
 (14,'The deployment status is READY and PostgreSQL is available.');

-- Deterministic [0,1) draw for message i, stream s.
CREATE OR REPLACE FUNCTION public.repro_draw(i bigint, s int) RETURNS double precision
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN ('x' || substr(md5(i::text || '/' || s), 1, 8))::bit(32)::bigint / 4294967296.0;

-- Body like load/search-engines/seed.ts: the same phrases, a shortened length mix
-- (60% 45-145, 30% 180-300, 10% 450 scalars), ticket number, and the i % 211 '開発 API' line.
CREATE OR REPLACE FUNCTION public.repro_body(i bigint) RETURNS text
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE
  b double precision := repro_draw(i, 1);
  target int := CASE WHEN b < .6 THEN 45 + floor(repro_draw(i, 2) * 100)::int
                     WHEN b < .9 THEN 180 + floor(repro_draw(i, 2) * 120)::int ELSE 450 END;
  body text := '';
  k int := 0;
BEGIN
  WHILE char_length(body) < target LOOP
    k := k + 1;
    body := body || (SELECT phrase FROM repro_phrases WHERE repro_phrases.i = floor(repro_draw(repro_body.i, 10 + 2 * k) * 15)::int)
                 || CASE WHEN repro_draw(i, 11 + 2 * k) < .3 THEN E'\n' ELSE ' ' END;
  END LOOP;
  body := body || ' ticket' || floor(repro_draw(i, 3) * 100000)::int || ' ';
  IF i % 211 = 0 THEN body := body || ' x%y a_b c\d 開発  API 開発 API'; END IF;
  RETURN body;
END $$;
