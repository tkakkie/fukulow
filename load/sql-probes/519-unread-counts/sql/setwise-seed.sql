-- #1370's D-100 r1 counts shape, or D-1000 r1 plus read history when
-- setwise.large is on. Run in one transaction in an empty migrated database.
CREATE TEMP TABLE fixture_orgs ON COMMIT DROP AS
SELECT n, md5('setwise-org-' || n)::uuid AS id
FROM generate_series(1, CASE WHEN current_setting('setwise.large') = 'on' THEN 3 ELSE 2 END) n;
INSERT INTO organizations (organization_id, name)
SELECT id, 'Organization ' || n FROM fixture_orgs;

CREATE TEMP TABLE fixture_members ON COMMIT DROP AS
SELECT n, md5('setwise-account-' || n)::uuid AS account
FROM generate_series(1, 4000) n;
INSERT INTO accounts (id, email, password_hash)
SELECT account, 'setwise-' || n || '@example.invalid', 'unused' FROM fixture_members;
INSERT INTO users (organization_id, id, account_id, name, role)
SELECT o.id, md5('setwise-member-' || o.n || '-' || m.n)::uuid, m.account,
    CASE m.n WHEN 1 THEN 'Load Owner' WHEN 2 THEN 'Reader' ELSE 'Load Member' END,
    CASE WHEN m.n = 1 OR o.n <> 1 THEN 'owner' ELSE 'member' END
FROM fixture_orgs o CROSS JOIN fixture_members m
WHERE o.n = 1 OR (o.n = 2 AND m.n = 2) OR (o.n = 3 AND m.n = 1);

CREATE TEMP TABLE fixture_channels ON COMMIT DROP AS
SELECT o.n AS org_number, o.id AS org, c.n, md5('setwise-channel-' || o.n || '-' || c.n)::uuid AS id,
    md5('setwise-member-' || o.n || CASE o.n WHEN 2 THEN '-2' ELSE '-1' END)::uuid AS sender
FROM fixture_orgs o CROSS JOIN generate_series(1, 200) c(n)
WHERE o.n = 1 OR current_setting('setwise.large') = 'on';
INSERT INTO channels (organization_id, id, name, visibility)
SELECT org, id, 'load-' || (n - 1), 'public' FROM fixture_channels ORDER BY org_number, n;

CREATE TEMP TABLE fixture_chains ON COMMIT DROP AS
SELECT c.*, size, CASE WHEN size = hot THEN 100 ELSE 0 END AS background,
    md5('setwise-root-' || size)::uuid AS root,
    md5('setwise-source-' || size)::uuid AS source,
    md5('setwise-destination-' || size)::uuid AS destination
FROM fixture_channels c
JOIN (VALUES (1, 1), (2, 10), (3, 100), (4, 1000)) sizes(channel, size) ON c.n = sizes.channel
CROSS JOIN (SELECT CASE WHEN current_setting('setwise.large') = 'on' THEN 1000 ELSE 100 END AS hot) settings
WHERE c.org_number = 1;

INSERT INTO topics (organization_id, channel_id, id, name, first_seq, last_seq, message_count)
SELECT org, id, source, 'source', background + 1,
    background + 2 + size - (size % 100 = 0)::int, 1 + size - size / 100
FROM fixture_chains
UNION ALL
SELECT org, id, destination, 'destination', background + 2, background + 2, 1 FROM fixture_chains
UNION ALL
SELECT c.org, c.id, md5(c.id || '/background/' || b.n)::uuid, 'background-' || b.n, b.n, b.n, 1
FROM fixture_chains c CROSS JOIN LATERAL generate_series(1, c.background) b(n);

INSERT INTO messages (organization_id, channel_id, id, sender, client_message_id, body, seq, topic_id)
SELECT t.organization_id, t.channel_id, gen_random_uuid(), c.sender, gen_random_uuid(),
    'Load test message', t.first_seq, t.id
FROM topics t JOIN fixture_chains c ON (c.org, c.id) = (t.organization_id, t.channel_id);

WITH chain AS (
    INSERT INTO messages (organization_id, channel_id, id, sender, client_message_id, body, seq, topic_id, reply_to_id, reply_root_id, deleted)
    SELECT c.org, c.id, CASE WHEN r.n = 1 THEN c.root ELSE gen_random_uuid() END, c.sender, gen_random_uuid(),
        'Load test message @{member:' || md5('setwise-member-1-2')::uuid || '}',
        c.background + 2 + r.n, c.source, CASE WHEN r.n > 1 THEN c.root END,
        CASE WHEN r.n > 1 THEN c.root END, r.n % 100 = 0
    FROM fixture_chains c CROSS JOIN LATERAL generate_series(1, c.size) r(n)
    ORDER BY c.n, r.n
    RETURNING organization_id, channel_id, id
)
INSERT INTO message_mentions (organization_id, channel_id, message_id, member_id)
SELECT organization_id, channel_id, id, md5('setwise-member-1-2')::uuid FROM chain;

INSERT INTO channel_message_sequences (organization_id, channel_id, seq)
SELECT org, id, background + 2 + size FROM fixture_chains;

-- Leave the four D chains untouched. Add already-read one-Message Topics to
-- other Channels so a few hundred counter rows cannot mask a bad join plan.
CREATE TEMP TABLE fixture_history_channels ON COMMIT DROP AS
SELECT * FROM fixture_channels
WHERE current_setting('setwise.large') = 'on' AND (org_number <> 1 OR n > 4);
INSERT INTO topics (organization_id, channel_id, id, name, first_seq, last_seq, message_count)
SELECT c.org, c.id, md5(c.id || '/history/' || h.n)::uuid, 'history-' || h.n, h.n, h.n, 1
FROM fixture_history_channels c CROSS JOIN generate_series(1, 20) h(n);
INSERT INTO messages (organization_id, channel_id, id, sender, client_message_id, body, seq, topic_id)
SELECT c.org, c.id, gen_random_uuid(), c.sender, gen_random_uuid(), 'Load test message', t.first_seq, t.id
FROM fixture_history_channels c JOIN topics t ON (c.org, c.id) = (t.organization_id, t.channel_id)
ORDER BY c.org_number, c.n, t.first_seq;
INSERT INTO channel_message_sequences (organization_id, channel_id, seq)
SELECT org, id, 20 FROM fixture_history_channels;

INSERT INTO topic_read_positions (organization_id, channel_id, member_id, topic_id, read_seq)
SELECT t.organization_id, t.channel_id, md5('setwise-member-1-2')::uuid, t.id, t.last_seq
FROM fixture_history_channels c JOIN topics t ON (c.org, c.id) = (t.organization_id, t.channel_id)
WHERE c.org_number = 1;
