CREATE SCHEMA block_filter;
CREATE TABLE block_filter.blocks (
    organization_id uuid NOT NULL,
    channel_id uuid NOT NULL,
    lo_seq bigint NOT NULL,
    hi_seq bigint NOT NULL CHECK (hi_seq >= lo_seq),
    min_at timestamptz NOT NULL,
    max_at timestamptz NOT NULL CHECK (max_at >= min_at),
    bits bytea NOT NULL,
    distinct_terms integer NOT NULL,
    body_bytes integer NOT NULL,
    messages integer NOT NULL,
    dirty boolean NOT NULL DEFAULT false,
    PRIMARY KEY (organization_id, channel_id, lo_seq)
);
ALTER TABLE block_filter.blocks ALTER COLUMN bits SET STORAGE PLAIN;
CREATE INDEX blocks_newest ON block_filter.blocks (organization_id, channel_id, max_at DESC, lo_seq DESC);
CREATE TABLE block_filter.coverage (
    organization_id uuid NOT NULL,
    channel_id uuid NOT NULL,
    hi_seq bigint NOT NULL,
    PRIMARY KEY (organization_id, channel_id)
);
ALTER TABLE block_filter.blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE block_filter.blocks FORCE ROW LEVEL SECURITY;
ALTER TABLE block_filter.coverage ENABLE ROW LEVEL SECURITY;
ALTER TABLE block_filter.coverage FORCE ROW LEVEL SECURITY;
ALTER TABLE public.messages FORCE ROW LEVEL SECURITY;
ALTER TABLE public.message_search_terms FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON block_filter.blocks FOR ALL
    USING (organization_id = public.fukulow_current_org()) WITH CHECK (organization_id = public.fukulow_current_org());
CREATE POLICY org_isolation ON block_filter.coverage FOR ALL
    USING (organization_id = public.fukulow_current_org()) WITH CHECK (organization_id = public.fukulow_current_org());
GRANT USAGE ON SCHEMA public, block_filter TO fukulow_app;
GRANT SELECT ON public.messages, public.message_search_terms, public.users, public.channels, public.channel_members TO fukulow_app;
GRANT SELECT, INSERT, UPDATE ON block_filter.blocks, block_filter.coverage TO fukulow_app;

CREATE FUNCTION block_filter.grams(body text) RETURNS SETOF text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$
SELECT gram FROM (
    SELECT scalar || lead(scalar) OVER (ORDER BY position) AS gram
    FROM string_to_table(body, NULL) WITH ORDINALITY AS chars(scalar, position)
) adjacent WHERE gram IS NOT NULL;
$$;

CREATE FUNCTION block_filter.hashes(terms text[]) RETURNS bigint[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$ SELECT coalesce(array_agg(hashtextextended(term COLLATE "C", seed) & 9223372036854775807
    ORDER BY term COLLATE "C", seed), '{}')
FROM (SELECT DISTINCT t COLLATE "C" AS term FROM unnest(terms) t) distinct_terms
CROSS JOIN generate_series(0, @hashes@ - 1) seed; $$;

CREATE FUNCTION block_filter.maybe_remaining(bits bytea, hashes bigint[]) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
    width integer := octet_length(bits) * 8;
BEGIN
    FOR i IN 4..cardinality(hashes) LOOP
        IF get_bit(bits, hashes[i] % width) = 0 THEN RETURN false; END IF;
    END LOOP;
    RETURN true;
END $$;

-- Most rejected filters miss on the first few bits. Inline these tests into the scan.
CREATE FUNCTION block_filter.maybe(bits bytea, hashes bigint[]) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT CASE WHEN get_bit(bits, hashes[1] % (octet_length(bits) * 8)) = 0 THEN false
        WHEN get_bit(bits, hashes[2] % (octet_length(bits) * 8)) = 0 THEN false
        WHEN get_bit(bits, hashes[3] % (octet_length(bits) * 8)) = 0 THEN false
        ELSE block_filter.maybe_remaining(bits, hashes) END;
$$;
