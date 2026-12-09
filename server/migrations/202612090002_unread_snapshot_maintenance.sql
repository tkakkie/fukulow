-- 202612090004 replaces this initial switch lookup with a snapshot header
-- lookup so GC also reaches Organizations whose switch row was deleted.
CREATE FUNCTION unread_snapshot_gc_organization(after_org uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT e.organization_id FROM public.unread_snapshot_enabled e
    WHERE after_org IS NULL OR e.organization_id > after_org ORDER BY e.organization_id LIMIT 1
$$;
REVOKE ALL ON FUNCTION unread_snapshot_gc_organization(uuid) FROM PUBLIC;

CREATE FUNCTION unread_snapshot_gc(o uuid, after_channel uuid, after_frontier bigint, after_snapshot uuid)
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
    IF NOT EXISTS (SELECT FROM public.unread_snapshot_enabled e WHERE e.organization_id = o FOR SHARE) THEN RETURN; END IF;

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
REVOKE ALL ON FUNCTION unread_snapshot_gc(uuid, uuid, bigint, uuid) FROM PUBLIC;

-- Owner-only forward conversion. Each call fills at most one chunk for one
-- parent; it retains the pointer until every original Topic has a full tuple.
-- Call in separate READ COMMITTED transactions with snapshot creation disabled.
CREATE FUNCTION unread_snapshot_convert(o uuid, c uuid, m uuid) RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    chunk CONSTANT integer := 4096;
    p record;
    mismatch boolean;
BEGIN
    IF public.fukulow_current_org() IS DISTINCT FROM o OR current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'Unread conversion requires Organization scope and READ COMMITTED';
    END IF;
    PERFORM FROM public.organizations g WHERE g.organization_id = o FOR NO KEY UPDATE;
    PERFORM FROM public.channels ch WHERE (ch.organization_id, ch.id) = (o, c) FOR NO KEY UPDATE;
    PERFORM pg_advisory_xact_lock(hashtextextended(o::text, 142));
    IF EXISTS (SELECT FROM public.unread_snapshot_enabled e WHERE e.organization_id = o) THEN
        RAISE EXCEPTION 'Disable unread snapshot creation before conversion';
    END IF;
    SELECT r.initial_seq, r.snapshot_id, r.snapshot_has_own INTO p FROM public.channel_read_positions r
    WHERE (r.organization_id, r.channel_id, r.member_id) = (o, c, m) AND r.snapshot_id IS NOT NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;

    -- Confirm the ordinal trigger writes the full inherited tuple from the
    -- immutable snapshot. Keep explicit marks and already-filled rows.
    WITH inherited AS MATERIALIZED (
        SELECT t.topic_id, t.total_ordinal, COALESCE(a.own_ordinal, 0) AS own_ordinal
        FROM public.unread_snapshot_totals t
        LEFT JOIN public.unread_snapshot_own a ON p.snapshot_has_own
            AND (a.organization_id, a.channel_id, a.frontier, a.snapshot_id, a.topic_id, a.member_id)
                = (o, c, p.initial_seq, p.snapshot_id, t.topic_id, m)
        WHERE (t.organization_id, t.channel_id, t.frontier, t.snapshot_id)
            = (o, c, p.initial_seq, p.snapshot_id)
            AND NOT EXISTS (SELECT FROM public.topic_read_positions r
                WHERE (r.organization_id, r.channel_id, r.member_id, r.topic_id) = (o, c, m, t.topic_id))
        ORDER BY t.topic_id LIMIT chunk
    ), inserted AS (
        INSERT INTO public.topic_read_positions (organization_id, channel_id, member_id, topic_id, read_seq)
        SELECT o, c, m, i.topic_id, p.initial_seq FROM inherited i
        RETURNING topic_id, read_seq, read_ordinal, read_own_ordinal
    )
    SELECT EXISTS (SELECT FROM inherited i LEFT JOIN inserted r USING (topic_id)
        WHERE (r.read_seq, r.read_ordinal, r.read_own_ordinal)
            IS DISTINCT FROM (p.initial_seq, i.total_ordinal, i.own_ordinal)) INTO mismatch;
    IF mismatch THEN RAISE EXCEPTION 'Unread conversion changed an inherited tuple'; END IF;

    IF NOT EXISTS (SELECT FROM public.unread_snapshot_totals t
        WHERE (t.organization_id, t.channel_id, t.frontier, t.snapshot_id) = (o, c, p.initial_seq, p.snapshot_id)
            AND NOT EXISTS (SELECT FROM public.topic_read_positions r
                WHERE (r.organization_id, r.channel_id, r.member_id, r.topic_id) = (o, c, m, t.topic_id))) THEN
        UPDATE public.channel_read_positions r SET snapshot_id = NULL, snapshot_has_own = NULL
        WHERE (r.organization_id, r.channel_id, r.member_id) = (o, c, m);
    END IF;
    RETURN true;
END $$;
REVOKE ALL ON FUNCTION unread_snapshot_convert(uuid, uuid, uuid) FROM PUBLIC;
