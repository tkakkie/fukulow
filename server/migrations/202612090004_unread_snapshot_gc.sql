CREATE OR REPLACE FUNCTION unread_snapshot_pointer_fixed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    retired timestamptz;
BEGIN
    IF TG_OP = 'DELETE' THEN
        -- The invoker-side Member and grant triggers remove positions on loss.
        -- Only an owner or a nested trigger may delete a shared position.
        IF pg_trigger_depth() = 1 AND NOT EXISTS (
            SELECT FROM pg_class WHERE oid = 'public.channel_read_positions'::regclass
                AND relowner = (current_user::regrole)::oid
        ) THEN
            RAISE EXCEPTION 'Unread snapshot position cannot be deleted directly' USING ERRCODE = 'insufficient_privilege';
        END IF;
        RETURN OLD;
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NOT EXISTS (
            SELECT FROM pg_class WHERE oid = 'public.channel_read_positions'::regclass
                AND relowner = (current_user::regrole)::oid
        ) THEN
            RAISE EXCEPTION 'Unread snapshot cannot be attached' USING ERRCODE = 'check_violation';
        END IF;
        IF pg_trigger_depth() = 1 THEN
            -- Lock even an unretired header so GC cannot retire it before the FK check.
            SELECT s.retired_at INTO retired FROM public.unread_snapshots s
            WHERE (s.organization_id, s.channel_id, s.frontier, s.snapshot_id)
                = (NEW.organization_id, NEW.channel_id, NEW.initial_seq, NEW.snapshot_id)
            FOR KEY SHARE;
            IF retired IS NOT NULL THEN
                RAISE EXCEPTION 'Unread snapshot cannot be attached' USING ERRCODE = 'check_violation';
            END IF;
        END IF;
        RETURN NEW;
    END IF;

    IF (NEW.organization_id, NEW.channel_id, NEW.member_id, NEW.membership_revision, NEW.initial_seq)
        IS DISTINCT FROM (OLD.organization_id, OLD.channel_id, OLD.member_id, OLD.membership_revision, OLD.initial_seq)
        AND (OLD.snapshot_id IS NOT NULL OR NEW.snapshot_id IS NOT NULL) THEN
        RAISE EXCEPTION 'Unread snapshot pointer key is immutable' USING ERRCODE = 'check_violation';
    END IF;

    IF (OLD.snapshot_id, OLD.snapshot_has_own) IS DISTINCT FROM (NEW.snapshot_id, NEW.snapshot_has_own) THEN
        -- The owner may clear a pointer only after the forward conversion has
        -- filled every inherited Topic position. Runtime has no pointer DML.
        IF NEW.snapshot_id IS NOT NULL OR NEW.snapshot_has_own IS NOT NULL OR NOT EXISTS (
            SELECT FROM pg_class WHERE oid = 'public.channel_read_positions'::regclass
                AND relowner = (current_user::regrole)::oid
        ) OR EXISTS (
            SELECT FROM public.unread_snapshot_totals t
            WHERE (t.organization_id, t.channel_id, t.frontier, t.snapshot_id)
                = (OLD.organization_id, OLD.channel_id, OLD.initial_seq, OLD.snapshot_id)
                AND NOT EXISTS (
                    SELECT FROM public.topic_read_positions p
                    WHERE (p.organization_id, p.channel_id, p.member_id, p.topic_id)
                        = (OLD.organization_id, OLD.channel_id, OLD.member_id, t.topic_id)
                )
        ) THEN
            RAISE EXCEPTION 'Unread snapshot pointer is immutable' USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER channel_read_positions_snapshot_delete BEFORE DELETE ON channel_read_positions
FOR EACH ROW WHEN (OLD.snapshot_id IS NOT NULL) EXECUTE FUNCTION unread_snapshot_pointer_fixed();

-- Discovery crosses Organizations only to return one id. Seek past the previous
-- Organization's snapshot headers, including those left after disabling creation.
CREATE OR REPLACE FUNCTION unread_snapshot_gc_organization(after_org uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT CASE WHEN after_org IS NULL THEN (
        SELECT s.organization_id FROM public.unread_snapshots s
        ORDER BY s.organization_id LIMIT 1
    ) ELSE (
        SELECT s.organization_id FROM public.unread_snapshots s
        WHERE s.organization_id > after_org ORDER BY s.organization_id LIMIT 1
    ) END
$$;

CREATE OR REPLACE FUNCTION unread_snapshot_gc(o uuid, after_channel uuid, after_frontier bigint, after_snapshot uuid)
RETURNS TABLE (channel_id uuid, frontier bigint, snapshot_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
    chunk CONSTANT integer := 4096;
    removed integer;
    candidate record;
BEGIN
    IF public.fukulow_current_org() IS DISTINCT FROM o THEN
        RAISE EXCEPTION 'Unread snapshot GC requires Organization scope' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'Unread snapshot GC requires READ COMMITTED' USING ERRCODE = 'invalid_transaction_state';
    END IF;
    IF NOT pg_try_advisory_xact_lock(hashtextextended(o::text, 142)) THEN RETURN; END IF;

    -- Keep discovery bounded even if an Organization has many live snapshots.
    WITH page AS MATERIALIZED (
        SELECT s.channel_id, s.frontier, s.snapshot_id
        FROM public.unread_snapshots s WHERE s.organization_id = o
            AND (after_channel IS NULL OR (s.channel_id, s.frontier, s.snapshot_id)
                > (after_channel, after_frontier, after_snapshot))
        ORDER BY s.channel_id, s.frontier, s.snapshot_id LIMIT 64
    ), unreferenced AS MATERIALIZED (
        SELECT s.* FROM page s WHERE NOT EXISTS (
            SELECT FROM public.channel_read_positions p WHERE p.snapshot_id IS NOT NULL
                AND (p.organization_id, p.channel_id, p.initial_seq, p.snapshot_id)
                    = (o, s.channel_id, s.frontier, s.snapshot_id))
        ORDER BY s.channel_id, s.frontier, s.snapshot_id LIMIT 1
    )
    SELECT s.*, true AS collect INTO candidate FROM unreferenced s
    UNION ALL (
        SELECT s.*, false AS collect FROM page s WHERE NOT EXISTS (SELECT FROM unreferenced)
        ORDER BY s.channel_id DESC, s.frontier DESC, s.snapshot_id DESC LIMIT 1
    );
    IF NOT FOUND THEN RETURN; END IF;
    RETURN QUERY SELECT candidate.channel_id, candidate.frontier, candidate.snapshot_id;
    IF NOT candidate.collect THEN RETURN; END IF;

    PERFORM FROM public.unread_snapshots s
    WHERE (s.organization_id, s.channel_id, s.frontier, s.snapshot_id)
        = (o, candidate.channel_id, candidate.frontier, candidate.snapshot_id)
    FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN RETURN; END IF;
    -- The header lock conflicts with FK key-share locks. Check again in a
    -- fresh statement in case discovery raced a committed reference.
    IF EXISTS (SELECT FROM public.channel_read_positions p
        WHERE (p.organization_id, p.channel_id, p.initial_seq, p.snapshot_id)
            = (o, candidate.channel_id, candidate.frontier, candidate.snapshot_id)) THEN RETURN; END IF;
    UPDATE public.unread_snapshots s SET retired_at = clock_timestamp()
    WHERE (s.organization_id, s.channel_id, s.frontier, s.snapshot_id)
        = (o, candidate.channel_id, candidate.frontier, candidate.snapshot_id) AND s.retired_at IS NULL;

    WITH batch AS (
        SELECT d.topic_id, d.member_id FROM public.unread_snapshot_own d
        WHERE (d.organization_id, d.channel_id, d.frontier, d.snapshot_id)
            = (o, candidate.channel_id, candidate.frontier, candidate.snapshot_id)
        ORDER BY d.topic_id, d.member_id LIMIT chunk
    )
    DELETE FROM public.unread_snapshot_own d USING batch b
    WHERE (d.organization_id, d.channel_id, d.frontier, d.snapshot_id, d.topic_id, d.member_id)
        = (o, candidate.channel_id, candidate.frontier, candidate.snapshot_id, b.topic_id, b.member_id);
    GET DIAGNOSTICS removed = ROW_COUNT;
    IF removed < chunk THEN
        WITH batch AS (
            SELECT d.topic_id FROM public.unread_snapshot_totals d
            WHERE (d.organization_id, d.channel_id, d.frontier, d.snapshot_id)
                = (o, candidate.channel_id, candidate.frontier, candidate.snapshot_id)
            ORDER BY d.topic_id LIMIT chunk - removed
        )
        DELETE FROM public.unread_snapshot_totals d USING batch b
        WHERE (d.organization_id, d.channel_id, d.frontier, d.snapshot_id, d.topic_id)
            = (o, candidate.channel_id, candidate.frontier, candidate.snapshot_id, b.topic_id);

        DELETE FROM public.unread_snapshots s
        WHERE (s.organization_id, s.channel_id, s.frontier, s.snapshot_id)
            = (o, candidate.channel_id, candidate.frontier, candidate.snapshot_id)
            AND NOT EXISTS (SELECT FROM public.unread_snapshot_totals d
                WHERE (d.organization_id, d.channel_id, d.frontier, d.snapshot_id)
                    = (s.organization_id, s.channel_id, s.frontier, s.snapshot_id))
            AND NOT EXISTS (SELECT FROM public.channel_read_positions p
                WHERE (p.organization_id, p.channel_id, p.initial_seq, p.snapshot_id)
                    = (s.organization_id, s.channel_id, s.frontier, s.snapshot_id));
    END IF;
END $$;
