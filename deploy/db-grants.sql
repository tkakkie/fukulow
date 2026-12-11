DO $$
BEGIN
    EXECUTE format('REVOKE CREATE, TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
    EXECUTE format('REVOKE ALL ON DATABASE %I FROM fukulow_app', current_database());
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO fukulow_app', current_database());
END $$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM fukulow_app;
GRANT USAGE ON SCHEMA public TO fukulow_app;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM fukulow_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO fukulow_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM fukulow_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO fukulow_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM fukulow_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO fukulow_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM fukulow_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE ON SEQUENCES TO fukulow_app;
-- pg_restore --no-acl resets function ACLs to the PUBLIC default; the
-- SECURITY DEFINER bootstrap/maintenance functions stay app-only.
DO $$
BEGIN
    IF to_regprocedure('public.fukulow_setup_required()') IS NOT NULL THEN
        REVOKE ALL ON FUNCTION public.fukulow_setup_required() FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.fukulow_setup_required() TO fukulow_app;
    END IF;
    IF to_regprocedure('public.fukulow_next_maintenance_organization(uuid)') IS NOT NULL THEN
        REVOKE ALL ON FUNCTION public.fukulow_next_maintenance_organization(uuid) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.fukulow_next_maintenance_organization(uuid) TO fukulow_app;
    END IF;
    IF to_regprocedure('public.fukulow_receipt_discovery_organizations(uuid)') IS NOT NULL THEN
        REVOKE ALL ON FUNCTION public.fukulow_receipt_discovery_organizations(uuid) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.fukulow_receipt_discovery_organizations(uuid) TO fukulow_app;
    END IF;
END $$;
-- SQLx creates its bookkeeping table after initdb; reapply after migrations.
DO $$
BEGIN
    IF to_regclass('public._sqlx_migrations') IS NOT NULL THEN
        REVOKE ALL ON public._sqlx_migrations FROM fukulow_app;
        GRANT SELECT ON public._sqlx_migrations TO fukulow_app;
    END IF;
END $$;

-- The ledger's counter identities and resync fence are owner-managed.
DO $$
BEGIN
    IF to_regclass('public.attachment_usage') IS NOT NULL THEN
        REVOKE ALL ON public.attachment_usage FROM fukulow_app;
        GRANT SELECT, UPDATE (usage_month, previous_spent, spent, next_spent,
            bucket_microtokens, bucket_stamp_us) ON public.attachment_usage TO fukulow_app;
    END IF;
END $$;

-- Reapply after broad grants and after restore; Channel positions are append-only.
DO $$
BEGIN
    IF to_regclass('public.channel_log') IS NOT NULL THEN
        REVOKE ALL ON public.channel_log FROM fukulow_app;
        GRANT SELECT, INSERT ON public.channel_log TO fukulow_app;
    END IF;
END $$;

-- Restore epochs cannot be chosen or rotated by the runtime role. Setup uses the default.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='organizations' AND column_name='history_generation') THEN
        REVOKE INSERT, UPDATE ON public.organizations FROM fukulow_app;
        GRANT INSERT (organization_id, name), UPDATE (organization_id, name) ON public.organizations TO fukulow_app;
    END IF;
END $$;

-- Apply the retention and immutable-column grants after the Create cutover,
-- including after a no-ACL restore. Roles can also run against the old schema.
DO $$
BEGIN
    IF to_regprocedure('public.fukulow_message_creation_fixed()') IS NOT NULL THEN
        REVOKE ALL ON public.messages FROM fukulow_app;
        GRANT SELECT, INSERT ON public.messages TO fukulow_app;
        GRANT UPDATE (body, topic_id, version, deleted) ON public.messages TO fukulow_app;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='messages' AND column_name='reactions_version') THEN
            GRANT UPDATE (reactions_version) ON public.messages TO fukulow_app;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='messages' AND column_name='edited_at') THEN
            GRANT UPDATE (edited_at) ON public.messages TO fukulow_app;
        END IF;
    END IF;
END $$;

-- Snapshot data is produced by the access trigger. Only scoped maintenance
-- may retire it. The enable rows and forward conversion belong to the owner.
DO $$
BEGIN
    IF to_regclass('public.unread_snapshots') IS NOT NULL THEN
        REVOKE ALL ON public.unread_snapshot_enabled, public.unread_snapshots,
            public.unread_snapshot_totals, public.unread_snapshot_own FROM fukulow_app;
        GRANT SELECT ON public.unread_snapshots, public.unread_snapshot_totals,
            public.unread_snapshot_own TO fukulow_app;
        REVOKE INSERT, UPDATE ON public.channel_read_positions FROM fukulow_app;
        GRANT INSERT (organization_id, channel_id, member_id, membership_revision, initial_seq, read_seq),
              UPDATE (organization_id, channel_id, member_id, membership_revision, initial_seq, read_seq,
                      read_ordinal, read_own_ordinal)
            ON public.channel_read_positions TO fukulow_app;
        REVOKE ALL ON FUNCTION public.unread_channel_access(),
            public.unread_snapshot_pointer_fixed(), public.unread_snapshot_initialize(uuid, uuid, bigint),
            public.unread_snapshot_gc_organization(uuid), public.unread_snapshot_gc(uuid, uuid, bigint, uuid),
            public.unread_snapshot_convert(uuid, uuid, uuid) FROM PUBLIC, fukulow_app;
        GRANT EXECUTE ON FUNCTION public.unread_snapshot_gc_organization(uuid),
            public.unread_snapshot_gc(uuid, uuid, bigint, uuid) TO fukulow_app;
    END IF;
END $$;

-- Older schemas reconcile Member and grant changes with invoker-side triggers.
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_catalog.pg_proc
        WHERE oid = to_regprocedure('public.unread_member_access()') AND prosecdef) THEN
        REVOKE ALL ON FUNCTION public.unread_member_access(), public.unread_channel_grant(),
            public.initialize_unread(uuid, uuid, uuid, bigint) FROM PUBLIC, fukulow_app;
        REVOKE INSERT, UPDATE, DELETE ON public.channel_read_positions, public.topic_read_positions FROM fukulow_app;
        GRANT UPDATE (read_seq) ON public.channel_read_positions, public.topic_read_positions TO fukulow_app;
        GRANT INSERT (organization_id, channel_id, member_id, topic_id, read_seq)
            ON public.topic_read_positions TO fukulow_app;
    END IF;
END $$;
