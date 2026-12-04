-- Messages owns the positions and their append ordinals. Ordinary INSERTs
-- (including owner SQL and SET ROLE) still derive them, as do all UPDATEs.
-- Only the database owner's SECURITY DEFINER insert inside an access trigger
-- can supply the pair. No other definer writes positions.
CREATE OR REPLACE TRIGGER channel_read_positions_ordinals BEFORE UPDATE ON public.channel_read_positions
FOR EACH ROW EXECUTE FUNCTION public.unread_position_ordinals();
CREATE TRIGGER channel_read_positions_insert_ordinals BEFORE INSERT ON public.channel_read_positions
FOR EACH ROW WHEN (
    NEW.read_ordinal IS NULL OR NEW.read_own_ordinal IS NULL
    OR pg_catalog.pg_trigger_depth() = 0
    OR current_user = COALESCE(NULLIF(pg_catalog.current_setting('role'), 'none'), session_user::text)::name
    OR NOT pg_catalog.pg_has_role(current_user, 'pg_database_owner', 'USAGE')
) EXECUTE FUNCTION public.unread_position_ordinals();

CREATE OR REPLACE TRIGGER topic_read_positions_ordinals BEFORE UPDATE ON public.topic_read_positions
FOR EACH ROW EXECUTE FUNCTION public.unread_position_ordinals();
CREATE TRIGGER topic_read_positions_insert_ordinals BEFORE INSERT ON public.topic_read_positions
FOR EACH ROW WHEN (
    NEW.read_ordinal IS NULL OR NEW.read_own_ordinal IS NULL
    OR pg_catalog.pg_trigger_depth() = 0
    OR current_user = COALESCE(NULLIF(pg_catalog.current_setting('role'), 'none'), session_user::text)::name
    OR NOT pg_catalog.pg_has_role(current_user, 'pg_database_owner', 'USAGE')
) EXECUTE FUNCTION public.unread_position_ordinals();

-- The access triggers already hold #142. Re-enter it here so the initializer
-- also serializes its eligibility snapshot if invoked from another trigger.
-- NULL m selects admissions on a public Channel.
CREATE FUNCTION public.insert_unread_baselines(o uuid, c uuid, m uuid, revision bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = on
AS $$
DECLARE
    caller name := COALESCE(NULLIF(current_setting('role'), 'none'), session_user::text)::name;
BEGIN
    -- Trigger depth checks the call path. The caller's INSERT privileges and,
    -- for non-owner callers, matching Organization context authorize the write.
    IF pg_trigger_depth() = 0 OR o IS NULL
        OR NOT has_table_privilege(caller, 'public.channel_read_positions', 'INSERT')
        OR NOT has_table_privilege(caller, 'public.topic_read_positions', 'INSERT')
        OR (current_user <> caller AND o IS DISTINCT FROM public.fukulow_current_org())
    THEN
        RAISE EXCEPTION 'Unread initialization requires a scoped access trigger' USING ERRCODE = '42501';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended(o::text, 142));

    -- Wait out unresolved sends, then take a fresh READ COMMITTED snapshot.
    -- Keep each Channel's barrier immediately before its own baseline write.
    PERFORM pg_advisory_xact_lock_shared(hashtextextended(o::text || '/' || c::text, 135));
    WITH frontier AS MATERIALIZED (
        SELECT COALESCE((
            SELECT seq FROM public.channel_message_sequences WHERE organization_id = o AND channel_id = c
        ), 0) AS b
    ), baseline AS MATERIALIZED (
        -- Retained Messages bound the A3 correction keys as well. If a direct
        -- writer left a Message above the counter, let the general triggers
        -- derive the pairs at b. Use one indexed probe for the entire batch.
        SELECT b, NOT EXISTS (
            SELECT FROM public.messages WHERE organization_id = o AND channel_id = c AND seq > b
        ) AS exact
        FROM frontier
    ), inserted AS (
        INSERT INTO public.channel_read_positions
            (organization_id, channel_id, member_id, membership_revision, initial_seq, read_seq,
             read_ordinal, read_own_ordinal)
        SELECT o, c, u.id, u.membership_revision, b.b, b.b,
            CASE WHEN b.exact THEN COALESCE(total.appended, 0) END,
            CASE WHEN b.exact THEN COALESCE(own.appended, 0) END
        FROM (
            SELECT organization_id, id, membership_revision, role
            FROM public.users WHERE organization_id = o AND id = m
                AND membership_revision = revision AND deactivated_at IS NULL
            UNION ALL
            SELECT organization_id, id, membership_revision, role
            FROM public.users WHERE m IS NULL AND organization_id = o AND deactivated_at IS NULL
        ) u
        JOIN public.channels ch ON ch.organization_id = u.organization_id AND ch.id = c
        CROSS JOIN baseline b
        LEFT JOIN public.message_append_counts total ON
            (total.organization_id, total.channel_id, total.scope_id, total.member_id) =
            (o, c, '00000000-0000-0000-0000-000000000000'::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
        LEFT JOIN public.message_append_counts own ON
            (own.organization_id, own.channel_id, own.scope_id, own.member_id) =
            (o, c, '00000000-0000-0000-0000-000000000000'::uuid, u.id)
        WHERE (m IS NOT NULL OR (ch.visibility = 'public' AND ch.kind <> 'dm'))
            AND ((ch.visibility = 'public' AND u.role <> 'guest') OR EXISTS (
                SELECT FROM public.channel_members cm WHERE (cm.organization_id, cm.channel_id, cm.member_id,
                    cm.membership_revision) = (o, c, u.id, u.membership_revision)))
        ON CONFLICT DO NOTHING
        RETURNING member_id, initial_seq
    ), topic_totals AS MATERIALIZED (
        SELECT t.id, total.appended
        FROM public.topics t
        LEFT JOIN public.message_append_counts total ON
            (total.organization_id, total.channel_id, total.scope_id, total.member_id) =
            (o, c, t.id, '00000000-0000-0000-0000-000000000000'::uuid)
        WHERE t.organization_id = o AND t.channel_id = c
    )
    INSERT INTO public.topic_read_positions
        (organization_id, channel_id, member_id, topic_id, read_seq, read_ordinal, read_own_ordinal)
    SELECT o, c, i.member_id, t.id, i.initial_seq,
        CASE WHEN b.exact THEN COALESCE(t.appended, 0) END,
        CASE WHEN b.exact THEN COALESCE(own.appended, 0) END
    FROM inserted i
    CROSS JOIN baseline b
    CROSS JOIN topic_totals t
    LEFT JOIN public.message_append_counts own ON
        (own.organization_id, own.channel_id, own.scope_id, own.member_id) = (o, c, t.id, i.member_id)
    ON CONFLICT DO NOTHING;
END $$;
REVOKE EXECUTE ON FUNCTION public.insert_unread_baselines(uuid, uuid, uuid, bigint) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.initialize_unread(o uuid, c uuid, m uuid, revision bigint)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT FROM public.channel_read_positions WHERE organization_id = o AND channel_id = c
        AND member_id = m AND membership_revision = revision) THEN RETURN; END IF;
    PERFORM public.insert_unread_baselines(o, c, m, revision);
END $$;

CREATE OR REPLACE FUNCTION public.unread_channel_access() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.kind = 'dm' THEN RETURN NEW; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id::text, 142));
    IF TG_OP = 'UPDATE' THEN
        IF OLD.visibility = NEW.visibility THEN RETURN NEW; END IF;
        DELETE FROM public.channel_read_positions p
        WHERE p.organization_id = NEW.organization_id AND p.channel_id = NEW.id
            AND NEW.visibility = 'private' AND NOT EXISTS (
                SELECT FROM public.channel_members cm WHERE cm.organization_id = p.organization_id
                    AND cm.channel_id = p.channel_id AND cm.member_id = p.member_id
                    AND cm.membership_revision = p.membership_revision);
    END IF;
    IF NEW.visibility = 'public' THEN
        PERFORM public.insert_unread_baselines(NEW.organization_id, NEW.id, NULL, NULL);
    END IF;
    RETURN NEW;
END $$;
