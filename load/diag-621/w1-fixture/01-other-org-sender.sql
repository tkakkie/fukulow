-- Replica mode let the reference insert this Message without its sender.
-- Supply the existing Account's Member so pg_restore validates the Message FK.
INSERT INTO users (organization_id, id, account_id, name, role)
VALUES ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-00000000044d',
        '00000000-0000-4000-8000-00000000044d', 'Synthetic Member 1', 'owner');
