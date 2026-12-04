-- Query tokens are already normalized. The writer indexes every contiguous 2-gram and 3-gram.
WITH driving AS MATERIALIZED (
    SELECT candidate.term
    FROM unnest($3::text[]) WITH ORDINALITY AS candidate(term, rank)
    CROSS JOIN LATERAL (
        SELECT count(*) AS frequency
        FROM (
            SELECT 1
            FROM unnest($2::uuid[]) AS count_scope(channel_id)
            CROSS JOIN LATERAL (
                SELECT 1
                FROM message_search_terms t
                WHERE t.organization_id = $1 AND t.channel_id = count_scope.channel_id
                    AND t.term = candidate.term COLLATE pg_catalog."C"
                    AND (t.created_at, t.message_id) < ($5::text::timestamptz, $6::uuid)
                ORDER BY t.created_at DESC, t.message_id DESC
                LIMIT 16384
            ) per_scope
            LIMIT 16384
        ) capped
    ) counted
    WHERE candidate.rank <= 8
    ORDER BY counted.frequency, candidate.rank
    LIMIT 1
),
other_terms AS MATERIALIZED (
    SELECT coalesce(array_agg(gram ORDER BY other_token DESC, gram), '{}') AS terms
    FROM (
        SELECT substr(token, position, 3) COLLATE pg_catalog."C" AS gram,
            bool_or(strpos(token COLLATE pg_catalog."C", driving.term) = 0) AS other_token
        FROM driving
        CROSS JOIN unnest($4::text[]) AS query(token)
        CROSS JOIN LATERAL generate_series(1, greatest(char_length(token) - 2, 1)) AS positions(position)
        WHERE char_length(token) >= 2
            AND substr(token, position, 3) COLLATE pg_catalog."C" <> driving.term
        GROUP BY gram
    ) probes
),
candidates AS MATERIALIZED (
    SELECT c.channel_id, c.created_at, c.message_id, c.rank
    FROM unnest($2::uuid[]) AS scope(channel_id)
    CROSS JOIN LATERAL (
        SELECT t.channel_id, t.created_at, t.message_id,
            row_number() OVER (ORDER BY t.created_at DESC, t.message_id DESC) AS rank
        FROM message_search_terms t
        WHERE t.organization_id = $1 AND t.channel_id = scope.channel_id
            AND t.term = (SELECT term FROM driving) COLLATE pg_catalog."C"
            AND (t.created_at, t.message_id) < ($5::text::timestamptz, $6::uuid)
        ORDER BY t.created_at DESC, t.message_id DESC
        LIMIT $7 + 1
    ) c
),
bound AS MATERIALIZED (
    -- Every omitted candidate is strictly older than the newest K-th key.
    SELECT created_at, message_id FROM candidates WHERE rank = $7 + 1
    ORDER BY created_at DESC, message_id DESC LIMIT 1
),
bounded_page AS MATERIALIZED (
    SELECT c.message_id, c.created_at
    FROM (
        SELECT c.channel_id, c.created_at, c.message_id
        FROM candidates c
        WHERE NOT EXISTS (
            SELECT 1 FROM bound b WHERE (c.created_at, c.message_id) < (b.created_at, b.message_id)
        )
            AND NOT EXISTS (
                SELECT 1 FROM unnest((SELECT terms FROM other_terms)) AS other(term)
                WHERE NOT EXISTS (
                    SELECT 1 FROM message_search_terms o
                    WHERE o.organization_id = $1 AND o.channel_id = c.channel_id AND o.term = other.term
                        AND o.created_at = c.created_at AND o.message_id = c.message_id
                )
            )
        ORDER BY c.created_at DESC, c.message_id DESC
    ) c
    CROSS JOIN LATERAL (
        SELECT 1
        FROM messages m
        WHERE m.organization_id = $1 AND m.id = c.message_id
            AND m.channel_id = c.channel_id AND m.created_at = c.created_at
            AND NOT m.deleted
            AND NOT EXISTS (
                WITH normalized AS MATERIALIZED (SELECT public.fukulow_search_normalize(m.body) AS body)
                SELECT 1 FROM normalized CROSS JOIN unnest($4::text[]) AS query(token)
                WHERE strpos(normalized.body COLLATE pg_catalog."C", token) = 0
            )
        OFFSET 0
    ) matched
    -- Sort explicitly: the newest K hits must not depend on the join keeping the candidate order.
    ORDER BY c.created_at DESC, c.message_id DESC
    LIMIT $7 + 1
),
fallback AS MATERIALIZED (
    -- A full page includes the lookahead row used to decide whether to return a cursor.
    SELECT EXISTS (SELECT 1 FROM bound) AND (SELECT count(*) FROM bounded_page) <= $7 AS needed
)
SELECT page.message_id,
    to_char(page.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
FROM (
    SELECT message_id, created_at FROM bounded_page WHERE NOT (SELECT needed FROM fallback)
    UNION ALL
    -- Apply the same term probes while scanning until K verified hits per Channel.
    SELECT hit.message_id, hit.created_at
    FROM unnest($2::uuid[]) AS scope(channel_id)
    CROSS JOIN LATERAL (
        SELECT t.message_id, t.created_at
        FROM message_search_terms t
        CROSS JOIN LATERAL (
            SELECT 1
            FROM messages m
            WHERE m.organization_id = $1 AND m.id = t.message_id
                AND m.channel_id = t.channel_id AND m.created_at = t.created_at
                AND NOT m.deleted
                AND NOT EXISTS (
                    WITH normalized AS MATERIALIZED (SELECT public.fukulow_search_normalize(m.body) AS body)
                    SELECT 1 FROM normalized CROSS JOIN unnest($4::text[]) AS query(token)
                    WHERE strpos(normalized.body COLLATE pg_catalog."C", token) = 0
                )
            OFFSET 0
        ) matched
        WHERE t.organization_id = $1 AND t.channel_id = scope.channel_id
            AND t.term = (SELECT term FROM driving) COLLATE pg_catalog."C"
            AND (t.created_at, t.message_id) < ($5::text::timestamptz, $6::uuid)
            AND NOT EXISTS (
                SELECT 1 FROM unnest((SELECT terms FROM other_terms)) AS other(term)
                WHERE NOT EXISTS (
                    SELECT 1 FROM message_search_terms o
                    WHERE o.organization_id = $1 AND o.channel_id = t.channel_id AND o.term = other.term
                        AND o.created_at = t.created_at AND o.message_id = t.message_id
                )
            )
        ORDER BY t.created_at DESC, t.message_id DESC
        LIMIT $7 + 1
    ) hit
    WHERE (SELECT needed FROM fallback)
) page
ORDER BY page.created_at DESC, page.message_id DESC
LIMIT $7 + 1;
