-- Messages owns the shared Topic baseline. A missing enable row keeps Eager.
CREATE TABLE unread_snapshot_enabled (
    organization_id uuid PRIMARY KEY REFERENCES organizations (organization_id)
);
CREATE TABLE unread_snapshots (
    organization_id uuid NOT NULL,
    channel_id uuid NOT NULL,
    frontier bigint NOT NULL CHECK (frontier >= 0),
    snapshot_id uuid NOT NULL,
    retired_at timestamptz,
    PRIMARY KEY (organization_id, channel_id, frontier, snapshot_id),
    FOREIGN KEY (organization_id, channel_id) REFERENCES channels (organization_id, id)
);
CREATE TABLE unread_snapshot_totals (
    organization_id uuid NOT NULL,
    channel_id uuid NOT NULL,
    frontier bigint NOT NULL,
    snapshot_id uuid NOT NULL,
    topic_id uuid NOT NULL,
    total_ordinal bigint NOT NULL CHECK (total_ordinal >= 0),
    PRIMARY KEY (organization_id, channel_id, frontier, snapshot_id, topic_id) INCLUDE (total_ordinal),
    FOREIGN KEY (organization_id, channel_id, frontier, snapshot_id)
        REFERENCES unread_snapshots (organization_id, channel_id, frontier, snapshot_id),
    FOREIGN KEY (organization_id, channel_id, topic_id) REFERENCES topics (organization_id, channel_id, id)
);
CREATE TABLE unread_snapshot_own (
    organization_id uuid NOT NULL,
    channel_id uuid NOT NULL,
    frontier bigint NOT NULL,
    snapshot_id uuid NOT NULL,
    topic_id uuid NOT NULL,
    member_id uuid NOT NULL,
    own_ordinal bigint NOT NULL CHECK (own_ordinal > 0),
    PRIMARY KEY (organization_id, channel_id, frontier, snapshot_id, topic_id, member_id) INCLUDE (own_ordinal),
    FOREIGN KEY (organization_id, channel_id, frontier, snapshot_id, topic_id)
        REFERENCES unread_snapshot_totals (organization_id, channel_id, frontier, snapshot_id, topic_id),
    FOREIGN KEY (organization_id, member_id) REFERENCES users (organization_id, id)
);

DO $$
DECLARE
    relation text;
BEGIN
    FOREACH relation IN ARRAY ARRAY['unread_snapshot_enabled', 'unread_snapshots', 'unread_snapshot_totals', 'unread_snapshot_own']
    LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation);
        EXECUTE format('CREATE POLICY org_isolation ON public.%I FOR ALL
            USING (organization_id = public.fukulow_current_org())
            WITH CHECK (organization_id = public.fukulow_current_org())', relation);
    END LOOP;
    -- Default grants can be present before migrate reapplies db-grants.sql.
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'fukulow_app') THEN
        REVOKE ALL ON unread_snapshot_enabled, unread_snapshots, unread_snapshot_totals, unread_snapshot_own
            FROM fukulow_app;
    END IF;
END $$;

ALTER TABLE channel_read_positions ADD COLUMN snapshot_id uuid,
    ADD COLUMN snapshot_has_own boolean,
    ADD CONSTRAINT channel_read_positions_snapshot_flag CHECK ((snapshot_id IS NULL) = (snapshot_has_own IS NULL)),
    ADD CONSTRAINT channel_read_positions_snapshot_fk FOREIGN KEY (organization_id, channel_id, initial_seq, snapshot_id)
        REFERENCES unread_snapshots (organization_id, channel_id, frontier, snapshot_id) ON DELETE RESTRICT;
CREATE INDEX channel_read_positions_snapshot ON channel_read_positions
    (organization_id, channel_id, initial_seq, snapshot_id) WHERE snapshot_id IS NOT NULL;

CREATE FUNCTION unread_snapshot_pointer_fixed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.snapshot_id IS NOT NULL AND (NOT EXISTS (
            SELECT FROM pg_class WHERE oid = 'public.channel_read_positions'::regclass
                AND relowner = (current_user::regrole)::oid
        ) OR (pg_trigger_depth() = 1 AND EXISTS (
            SELECT FROM public.unread_snapshots s
            WHERE (s.organization_id, s.channel_id, s.frontier, s.snapshot_id)
                = (NEW.organization_id, NEW.channel_id, NEW.initial_seq, NEW.snapshot_id) AND s.retired_at IS NOT NULL
        ))) THEN
            RAISE EXCEPTION 'Unread snapshot cannot be attached' USING ERRCODE = 'check_violation';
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
CREATE TRIGGER channel_read_positions_snapshot_insert BEFORE INSERT ON channel_read_positions
FOR EACH ROW WHEN (NEW.snapshot_id IS NOT NULL) EXECUTE FUNCTION unread_snapshot_pointer_fixed();
CREATE TRIGGER channel_read_positions_snapshot_fixed BEFORE UPDATE ON channel_read_positions
FOR EACH ROW WHEN (OLD.snapshot_id IS NOT NULL OR NEW.snapshot_id IS NOT NULL)
EXECUTE FUNCTION unread_snapshot_pointer_fixed();
REVOKE ALL ON FUNCTION unread_snapshot_pointer_fixed() FROM PUBLIC;

CREATE FUNCTION unread_snapshot_initialize(o uuid, c uuid, frontier bigint) RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    min_members CONSTANT bigint := 100;
    max_density_percent CONSTANT integer := 5;
    nil CONSTANT uuid := '00000000-0000-0000-0000-000000000000';
    batch CONSTANT uuid := gen_random_uuid();
    members bigint;
    topic_count bigint;
    density_cap bigint;
    inserted bigint;
BEGIN
    IF public.fukulow_current_org() IS DISTINCT FROM o THEN
        RAISE EXCEPTION 'Unread snapshot requires Organization scope' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT count(*) INTO members
    FROM public.users u
    WHERE u.organization_id = o AND u.deactivated_at IS NULL AND u.role <> 'guest'
        AND NOT EXISTS (SELECT FROM public.channel_read_positions p
            WHERE (p.organization_id, p.channel_id, p.member_id) = (o, c, u.id));
    IF members < min_members THEN RETURN false; END IF;

    SELECT count(*) INTO topic_count FROM public.topics t WHERE (t.organization_id, t.channel_id) = (o, c);
    IF topic_count = 0 THEN RETURN false; END IF;
    -- Direct SQL can leave the counter behind an append. In that case use the
    -- Eager ordinal trigger, which derives the exact value at the counter.
    -- With no tail, message_count_ordinals reduces to the append counters.
    IF EXISTS (SELECT FROM public.messages m
        WHERE (m.organization_id, m.channel_id) = (o, c) AND m.seq > frontier) THEN
        RETURN false;
    END IF;
    density_cap := floor(topic_count::numeric * members * max_density_percent / 100);

    WITH admitted AS MATERIALIZED (
        SELECT u.id, u.membership_revision
        FROM public.users u
        WHERE u.organization_id = o AND u.deactivated_at IS NULL AND u.role <> 'guest'
            AND NOT EXISTS (SELECT FROM public.channel_read_positions p
                WHERE (p.organization_id, p.channel_id, p.member_id) = (o, c, u.id))
    ), appended AS NOT MATERIALIZED (
        SELECT k.scope_id AS topic_id, k.member_id, k.appended
        FROM public.message_append_counts k
        JOIN public.topics t ON (t.organization_id, t.channel_id, t.id) = (o, c, k.scope_id)
        JOIN admitted a ON a.id = k.member_id
        WHERE (k.organization_id, k.channel_id) = (o, c) AND k.member_id <> nil AND k.appended > 0
    ), corrections AS MATERIALIZED (
        SELECT x.scope_id AS topic_id, x.sender AS member_id, x.delta
        FROM public.message_count_corrections x
        JOIN public.topics t ON (t.organization_id, t.channel_id, t.id) = (o, c, x.scope_id)
        JOIN admitted a ON a.id = x.sender
        WHERE (x.organization_id, x.channel_id) = (o, c) AND x.seq <= frontier
    ), density AS (
        -- Routing counts live authorship. Stored ordinals count creations, so
        -- reads and forward conversion agree with Eager after further mutations.
        SELECT CASE WHEN EXISTS (SELECT FROM corrections) THEN (
            SELECT count(*) FROM (
                SELECT topic_id, member_id FROM (
                    SELECT topic_id, member_id, appended AS delta FROM appended
                    UNION ALL
                    SELECT topic_id, member_id, delta FROM corrections
                ) changes
                GROUP BY topic_id, member_id HAVING sum(delta) > 0
                LIMIT density_cap + 1
            ) live_authors
        ) ELSE (SELECT count(*) FROM (SELECT FROM appended LIMIT density_cap + 1) authors) END AS pairs
    ), header AS (
        INSERT INTO public.unread_snapshots (organization_id, channel_id, frontier, snapshot_id)
        SELECT o, c, frontier, batch FROM density WHERE pairs <= density_cap
        RETURNING snapshot_id
    ), totals AS (
        INSERT INTO public.unread_snapshot_totals
        SELECT o, c, frontier, h.snapshot_id, t.id, COALESCE(k.appended, 0)
        FROM header h CROSS JOIN public.topics t
        LEFT JOIN public.message_append_counts k
            ON (k.organization_id, k.channel_id, k.scope_id, k.member_id) = (o, c, t.id, nil)
        WHERE (t.organization_id, t.channel_id) = (o, c)
        RETURNING topic_id, snapshot_id
    ), own AS (
        INSERT INTO public.unread_snapshot_own
        SELECT o, c, frontier, t.snapshot_id, t.topic_id, s.member_id, s.appended
        FROM appended s JOIN totals t USING (topic_id)
        RETURNING member_id
    )
    INSERT INTO public.channel_read_positions
        (organization_id, channel_id, member_id, membership_revision, initial_seq, read_seq, snapshot_id, snapshot_has_own)
    SELECT o, c, a.id, a.membership_revision, frontier, frontier, h.snapshot_id, w.member_id IS NOT NULL
    FROM header h CROSS JOIN admitted a LEFT JOIN (SELECT DISTINCT member_id FROM own) w ON w.member_id = a.id;
    GET DIAGNOSTICS inserted = ROW_COUNT;
    RETURN inserted > 0;
END $$;
REVOKE ALL ON FUNCTION unread_snapshot_initialize(uuid, uuid, bigint) FROM PUBLIC;

CREATE OR REPLACE FUNCTION unread_channel_access() RETURNS trigger
-- The existing ordinal trigger resolves its helpers in public. The deployment
-- grants reserve DDL in that schema for the owner.
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    baseline bigint;
    scoped_org uuid := public.fukulow_current_org();
BEGIN
    IF NEW.kind = 'dm' THEN RETURN NEW; END IF;
    -- Runtime channel writes are already RLS-scoped. Allow unscoped owner
    -- bootstrap and maintenance to follow the legacy path.
    IF scoped_org IS NOT NULL AND scoped_org <> NEW.organization_id THEN
        RAISE EXCEPTION 'Unread Channel access requires matching Organization scope' USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id::text, 142));
    IF TG_OP = 'UPDATE' THEN
        IF OLD.visibility = NEW.visibility THEN RETURN NEW; END IF;
        DELETE FROM public.channel_read_positions p WHERE p.organization_id = NEW.organization_id AND p.channel_id = NEW.id
            AND NEW.visibility = 'private' AND NOT EXISTS (
                SELECT 1 FROM public.channel_members cm WHERE cm.organization_id = p.organization_id AND cm.channel_id = p.channel_id
                    AND cm.member_id = p.member_id AND cm.membership_revision = p.membership_revision);
    END IF;
    IF NEW.visibility = 'public' THEN
        PERFORM pg_advisory_xact_lock_shared(hashtextextended(NEW.organization_id::text || '/' || NEW.id::text, 135));
        IF TG_OP = 'UPDATE' AND scoped_org = NEW.organization_id AND EXISTS (
            SELECT FROM public.unread_snapshot_enabled e WHERE e.organization_id = NEW.organization_id FOR SHARE
        ) THEN
            -- Read the frontier in a fresh READ COMMITTED statement after #135.
            -- At stronger isolation levels a fresh statement cannot see a send
            -- committed during the wait, so only the legacy branch is eligible.
            IF current_setting('transaction_isolation') = 'read committed' THEN
                SELECT COALESCE((SELECT s.seq FROM public.channel_message_sequences s
                    WHERE (s.organization_id, s.channel_id) = (NEW.organization_id, NEW.id)), 0) INTO baseline;
                IF public.unread_snapshot_initialize(NEW.organization_id, NEW.id, baseline) THEN RETURN NEW; END IF;
            END IF;
        END IF;
        WITH inserted AS (
            INSERT INTO public.channel_read_positions
            SELECT NEW.organization_id, NEW.id, u.id, u.membership_revision, COALESCE(s.seq, 0), COALESCE(s.seq, 0)
            FROM public.users u LEFT JOIN public.channel_message_sequences s ON s.organization_id = NEW.organization_id AND s.channel_id = NEW.id
            WHERE u.organization_id = NEW.organization_id AND u.deactivated_at IS NULL AND (
                u.role <> 'guest' OR EXISTS (
                    SELECT 1 FROM public.channel_members cm WHERE cm.organization_id = NEW.organization_id AND cm.channel_id = NEW.id
                        AND cm.member_id = u.id AND cm.membership_revision = u.membership_revision))
            ON CONFLICT DO NOTHING
            RETURNING organization_id, channel_id, member_id, initial_seq
        )
        INSERT INTO public.topic_read_positions
        SELECT i.organization_id, i.channel_id, i.member_id, t.id, i.initial_seq
        FROM inserted i JOIN public.topics t ON t.organization_id = i.organization_id AND t.channel_id = i.channel_id
        ON CONFLICT DO NOTHING;
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION unread_channel_access() FROM PUBLIC;
