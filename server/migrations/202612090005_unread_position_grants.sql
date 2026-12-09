-- These triggers remove the Channel position on access loss. Its foreign key
-- cascades the removal to Topic positions. The parent writes are RLS-scoped.
ALTER FUNCTION public.unread_member_access() SECURITY DEFINER;
ALTER FUNCTION public.unread_member_access() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION public.unread_channel_grant() SECURITY DEFINER;
ALTER FUNCTION public.unread_channel_grant() SET search_path = pg_catalog, public, pg_temp;
REVOKE ALL ON FUNCTION public.unread_member_access(), public.unread_channel_grant(),
    public.initialize_unread(uuid, uuid, uuid, bigint) FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'fukulow_app') THEN
        REVOKE ALL ON FUNCTION public.unread_member_access(), public.unread_channel_grant(),
            public.initialize_unread(uuid, uuid, uuid, bigint) FROM fukulow_app;
        REVOKE INSERT, UPDATE, DELETE ON public.channel_read_positions, public.topic_read_positions FROM fukulow_app;
        GRANT SELECT, UPDATE (read_seq) ON public.channel_read_positions, public.topic_read_positions TO fukulow_app;
        GRANT INSERT (organization_id, channel_id, member_id, topic_id, read_seq)
            ON public.topic_read_positions TO fukulow_app;
    END IF;
END $$;
