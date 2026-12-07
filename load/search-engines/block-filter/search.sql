CREATE FUNCTION block_filter.read_range(o uuid, c uuid, lo bigint, hi bigint, words text[],
    before_at timestamptz, before_id uuid)
RETURNS TABLE(id uuid, created_at timestamptz, matched boolean)
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ WITH scanned AS MATERIALIZED (
    SELECT m.id, m.created_at, public.fukulow_search_normalize(m.body) AS body
    FROM public.messages m
    WHERE m.organization_id = o AND m.channel_id = c AND m.seq BETWEEN lo AND hi
        AND NOT m.deleted AND (m.created_at, m.id) < (before_at, before_id)
)
SELECT s.id, s.created_at, NOT EXISTS (
    SELECT 1 FROM unnest(words) token WHERE strpos(s.body COLLATE "C", token) = 0
)
FROM scanned s; $$;

CREATE FUNCTION block_filter.next_block(o uuid, c uuid, hashes bigint[], before_at timestamptz,
    at_most_at timestamptz, at_most_seq bigint, kth_at timestamptz)
RETURNS TABLE(lo_seq bigint, hi_seq bigint, max_at timestamptz, dirty boolean)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
SELECT b.lo_seq, b.hi_seq, b.max_at, b.dirty
FROM block_filter.blocks b
WHERE b.organization_id = o AND b.channel_id = c AND b.min_at <= before_at
    AND b.max_at >= kth_at AND (b.max_at, b.lo_seq) <= (at_most_at, at_most_seq)
    AND CASE WHEN b.dirty THEN true ELSE block_filter.maybe(b.bits, hashes) END
ORDER BY b.max_at DESC, b.lo_seq DESC LIMIT 1;
$$;

CREATE FUNCTION block_filter.channel_page(o uuid, c uuid, words text[], hashes bigint[],
    before_at timestamptz, before_id uuid, take int, profile boolean)
RETURNS TABLE(ids uuid[], dates timestamptz[], checked bigint, positive bigint, dirty_reads bigint, rechecked bigint,
    filter_ms double precision, message_ms double precision)
-- The keyset loop depends on ordered early exit, even when the planner sees a tiny table.
LANGUAGE plpgsql STABLE SET enable_sort = off AS $$
DECLARE
    b record;
    lo bigint;
    hi bigint := '9223372036854775807';
    at_most_at timestamptz := 'infinity';
    at_most_seq bigint := '9223372036854775807';
    kth_at timestamptz := '-infinity';
    started timestamptz;
    n bigint;
    next_ids uuid[];
    next_dates timestamptz[];
BEGIN
    checked := 0;
    positive := 0;
    dirty_reads := 0;
    rechecked := 0;
    filter_ms := 0;
    message_ms := 0;
    ids := '{}';
    dates := '{}';
    SELECT coalesce((SELECT hi_seq FROM block_filter.coverage
        WHERE organization_id = o AND channel_id = c), 0) + 1 INTO lo;

    -- Read the tail first. Resume the index scan only after a candidate, with
    -- the updated Kth time. Blocks at that time can still win on Message UUID.
    LOOP
        IF profile THEN started := clock_timestamp(); END IF;
        WITH scanned AS MATERIALIZED (
            SELECT * FROM block_filter.read_range(o, c, lo, hi, words, before_at, before_id)
        ), best AS (
            SELECT id, created_at FROM scanned WHERE matched
            UNION ALL SELECT * FROM unnest(ids, dates)
            ORDER BY created_at DESC, id DESC LIMIT take
        )
        SELECT CASE WHEN profile THEN (SELECT count(*) FROM scanned) ELSE 0 END,
            coalesce(array_agg(id ORDER BY created_at DESC, id DESC), '{}'),
            coalesce(array_agg(created_at ORDER BY created_at DESC, id DESC), '{}')
        INTO n, next_ids, next_dates FROM best;
        ids := next_ids;
        dates := next_dates;
        IF profile THEN
            message_ms := message_ms + extract(epoch FROM clock_timestamp() - started) * 1000;
            rechecked := rechecked + n;
        END IF;
        IF cardinality(dates) = take THEN kth_at := dates[take]; END IF;

        IF profile THEN started := clock_timestamp(); END IF;
        SELECT * INTO b FROM block_filter.next_block(o, c, hashes, before_at, at_most_at, at_most_seq, kth_at);
        IF profile THEN filter_ms := filter_ms + extract(epoch FROM clock_timestamp() - started) * 1000; END IF;
        IF b.lo_seq IS NULL THEN EXIT; END IF;
        IF profile THEN
            IF b.dirty THEN dirty_reads := dirty_reads + 1;
            ELSE positive := positive + 1;
            END IF;
        END IF;
        lo := b.lo_seq;
        hi := b.hi_seq;
        at_most_at := b.max_at;
        at_most_seq := b.lo_seq - 1;
    END LOOP;

    -- Any increase in the cutoff from a block is at or below that block's max_at.
    -- Thus even rejected blocks already visited are at or above the final cutoff.
    IF profile THEN
        SELECT count(*) INTO checked FROM block_filter.blocks stored
        WHERE stored.organization_id = o AND stored.channel_id = c AND stored.min_at <= before_at
            AND stored.max_at >= kth_at;
    END IF;
    RETURN NEXT;
END $$;
