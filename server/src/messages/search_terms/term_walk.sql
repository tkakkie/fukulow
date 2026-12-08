-- Walk disjoint, indexable ranges in lookup order. Regroup by Message once
-- via a cursor-backed disk-spilling sort, without a persistent by-Message index.
WITH RECURSIVE pages(keys) AS (
    SELECT ARRAY(
        SELECT t FROM public.message_search_terms t
        WHERE t.organization_id = $1
        ORDER BY t.channel_id, t.term, t.created_at DESC, t.message_id DESC
        LIMIT $2
    )
    UNION ALL
    SELECT ARRAY(
        SELECT next.row
        FROM (
            (SELECT t AS row, t.channel_id, t.term, t.created_at, t.message_id
             FROM public.message_search_terms t
             WHERE t.organization_id = $1
               AND t.channel_id = (boundary.key).channel_id
               AND t.term = (boundary.key).term
               AND (t.created_at, t.message_id) < ((boundary.key).created_at, (boundary.key).message_id)
             ORDER BY t.created_at DESC, t.message_id DESC LIMIT $2)
            UNION ALL
            (SELECT t, t.channel_id, t.term, t.created_at, t.message_id
             FROM public.message_search_terms t
             WHERE t.organization_id = $1
               AND t.channel_id = (boundary.key).channel_id
               AND t.term > (boundary.key).term
             ORDER BY t.term, t.created_at DESC, t.message_id DESC LIMIT $2)
            UNION ALL
            (SELECT t, t.channel_id, t.term, t.created_at, t.message_id
             FROM public.message_search_terms t
             WHERE t.organization_id = $1
               AND t.channel_id > (boundary.key).channel_id
             ORDER BY t.channel_id, t.term, t.created_at DESC, t.message_id DESC LIMIT $2)
        ) next
        ORDER BY next.channel_id, next.term, next.created_at DESC, next.message_id DESC
        LIMIT $2
    )
    FROM pages
    CROSS JOIN LATERAL (SELECT keys[cardinality(keys)] AS key) boundary
    WHERE cardinality(keys) = $2
)
SELECT t.channel_id, t.message_id, t.term, t.created_at::text AS created_at
FROM pages CROSS JOIN LATERAL unnest(pages.keys) t
ORDER BY t.message_id
