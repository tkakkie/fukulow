-- Bind Organization, Channel, creation time, Message, then the locked old and new term sets.
WITH old_terms AS (
    SELECT term COLLATE pg_catalog."C" AS term
    FROM unnest($5::text[]) AS terms(term)
), new_terms AS (
    SELECT term COLLATE pg_catalog."C" AS term
    FROM unnest($6::text[]) AS terms(term)
), removed_terms AS (
    SELECT term FROM old_terms
    EXCEPT
    SELECT term FROM new_terms
), deleted AS (
    DELETE FROM public.message_search_terms
    WHERE organization_id = $1
        AND channel_id = $2
        AND term = ANY(ARRAY(SELECT term FROM removed_terms))
        AND created_at = $3::text::timestamptz
        AND message_id = $4
    RETURNING 1
), inserted AS (
    INSERT INTO public.message_search_terms (organization_id, channel_id, term, created_at, message_id)
    SELECT $1, $2, added.term, $3::text::timestamptz, $4
    FROM (SELECT term FROM new_terms EXCEPT SELECT term FROM old_terms) AS added
    RETURNING 1
)
SELECT deleted.count AS deleted, inserted.count AS inserted,
    cardinality($6::text[])::bigint - inserted.count AS unchanged,
    (SELECT count(*) FROM removed_terms) AS expected_deleted
FROM (SELECT count(*) FROM deleted) AS deleted
CROSS JOIN (SELECT count(*) FROM inserted) AS inserted;
