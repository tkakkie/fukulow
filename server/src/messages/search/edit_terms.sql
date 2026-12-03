-- Bind Organization, Channel, creation time, Message, then distinct bytewise Terms.
-- With the Message row already locked, both writes use the same pre-diff snapshot.
WITH new_terms AS (
    SELECT term COLLATE pg_catalog."C" AS term
    FROM unnest($5::text[]) AS terms(term)
), existing AS MATERIALIZED (
    -- One maintenance-index scan per Edit; the lookup index would scan the Channel per term.
    SELECT term
    FROM public.message_search_terms
    WHERE organization_id = $1
        AND channel_id = $2
        AND message_id = $4
), deleted AS (
    DELETE FROM public.message_search_terms AS existing
    WHERE existing.organization_id = $1
        AND existing.channel_id = $2
        AND existing.message_id = $4
        AND NOT EXISTS (SELECT FROM new_terms WHERE new_terms.term = existing.term)
    RETURNING 1
), inserted AS (
    INSERT INTO public.message_search_terms (organization_id, channel_id, term, created_at, message_id)
    SELECT $1, $2, new_terms.term, $3::text::timestamptz, $4
    FROM new_terms
    WHERE NOT EXISTS (SELECT FROM existing WHERE existing.term = new_terms.term)
    RETURNING 1
)
SELECT deleted.count AS deleted, inserted.count AS inserted,
    cardinality($5::text[])::bigint - inserted.count AS unchanged
FROM (SELECT count(*) FROM deleted) AS deleted
CROSS JOIN (SELECT count(*) FROM inserted) AS inserted;
