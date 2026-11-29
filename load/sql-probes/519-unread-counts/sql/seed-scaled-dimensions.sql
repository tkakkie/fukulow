-- Create Channels before Messages so the existing access triggers set initial positions to zero.
INSERT INTO organizations (organization_id, name)
SELECT md5('org-' || o)::uuid, 'Org ' || o
FROM generate_series(1, :organizations) o;

INSERT INTO accounts (id, email, password_hash)
SELECT md5('acct-' || o || '-' || m)::uuid, 'm' || m || '@org' || o || '.invalid', 'x'
FROM generate_series(1, :organizations) o, generate_series(1, :members) m;

INSERT INTO users (organization_id, id, name, role, account_id)
SELECT md5('org-' || o)::uuid, md5('user-' || o || '-' || m)::uuid,
    'Member ' || m, CASE WHEN m = 1 THEN 'owner' ELSE 'member' END, md5('acct-' || o || '-' || m)::uuid
FROM generate_series(1, :organizations) o, generate_series(1, :members) m;
