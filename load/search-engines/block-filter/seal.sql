CREATE FUNCTION block_filter.store(o uuid, c uuid, lo bigint, hi bigint, first_at timestamptz,
    last_at timestamptz, bytes integer, bodies text[]) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    terms text[];
    bits bytea;
    packed_bytes integer;
BEGIN
    SELECT coalesce(array_agg(term), '{}') INTO terms FROM (
        SELECT DISTINCT term COLLATE "C" AS term
        FROM unnest(bodies) b CROSS JOIN LATERAL block_filter.grams(public.fukulow_search_normalize(b)) term
    ) distinct_terms;
    packed_bytes := least(@maxFilterBytes@, greatest(1, (cardinality(terms) * @bitsPerTerm@ + 7) / 8));
    SELECT decode(string_agg(lpad(to_hex(coalesce(mask, 0)), 2, '0'), '' ORDER BY byte.index), 'hex')
    INTO bits
    FROM generate_series(0, packed_bytes - 1) byte(index)
    LEFT JOIN (
        SELECT bit / 8 AS index, bit_or(1 << (bit % 8)::int) AS mask
        FROM (SELECT hash % (packed_bytes * 8) AS bit FROM unnest(block_filter.hashes(terms)) hash) positions
        GROUP BY bit / 8
    ) used USING (index);
    INSERT INTO block_filter.blocks
        (organization_id, channel_id, lo_seq, hi_seq, min_at, max_at, bits, distinct_terms, body_bytes, messages)
    VALUES (o, c, lo, hi, first_at, last_at, bits, cardinality(terms), bytes, cardinality(bodies));
END $$;

-- The harness has one sealer. Each call commits its blocks with the coverage update.
-- Message timestamps and sequence numbers are immutable in this experiment.
CREATE FUNCTION block_filter.seal(o uuid, c uuid, drain boolean, through_seq bigint DEFAULT 9223372036854775807)
RETURNS TABLE(full_blocks int, partial_blocks int)
LANGUAGE plpgsql AS $$
DECLARE
    covered bigint;
    lo bigint;
    hi bigint;
    first_at timestamptz;
    last_at timestamptz;
    bodies text[] := '{}';
    bytes integer := 0;
    m record;
BEGIN
    full_blocks := 0;
    partial_blocks := 0;
    SELECT coalesce((SELECT hi_seq FROM block_filter.coverage
        WHERE organization_id = o AND channel_id = c), 0) INTO covered;
    hi := covered;
    FOR m IN SELECT seq, created_at, body, octet_length(body) AS bytes
        FROM public.messages WHERE organization_id = o AND channel_id = c AND seq > covered AND seq <= through_seq
        ORDER BY seq
    LOOP
        IF m.bytes > @blockBytes@ THEN RAISE EXCEPTION 'Message exceeds block text budget'; END IF;
        IF cardinality(bodies) > 0 AND bytes + m.bytes > @blockBytes@ THEN
            PERFORM block_filter.store(o, c, lo, hi, first_at, last_at, bytes, bodies);
            covered := hi;
            full_blocks := full_blocks + 1;
            bodies := '{}';
            bytes := 0;
        END IF;
        IF cardinality(bodies) = 0 THEN
            lo := m.seq;
            first_at := m.created_at;
            last_at := m.created_at;
        END IF;
        hi := m.seq;
        first_at := least(first_at, m.created_at);
        last_at := greatest(last_at, m.created_at);
        bodies := array_append(bodies, m.body);
        bytes := bytes + m.bytes;
        IF bytes = @blockBytes@ THEN
            PERFORM block_filter.store(o, c, lo, hi, first_at, last_at, bytes, bodies);
            covered := hi;
            full_blocks := full_blocks + 1;
            bodies := '{}';
            bytes := 0;
        END IF;
    END LOOP;
    IF drain AND cardinality(bodies) > 0 THEN
        PERFORM block_filter.store(o, c, lo, hi, first_at, last_at, bytes, bodies);
        covered := hi;
        partial_blocks := 1;
    END IF;
    IF full_blocks + partial_blocks > 0 THEN
        INSERT INTO block_filter.coverage VALUES (o, c, covered)
        ON CONFLICT (organization_id, channel_id) DO UPDATE SET hi_seq = excluded.hi_seq;
    END IF;
    RETURN NEXT;
END $$;
