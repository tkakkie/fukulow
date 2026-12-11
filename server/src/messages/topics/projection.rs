use axum::{
    extract::{
        Path, Query, State,
        rejection::{PathRejection, QueryRejection},
    },
    response::Response,
};
use sqlx::Row;
use uuid::Uuid;

use super::{
    ListProjectionQuery, TimelineItem, TimelinePage, TimelineProjection, TopicPage, TopicSummary,
    TopicSummaryResponse,
};
use crate::{
    AppState,
    auth::{Auth, ErrorBody, member_queries::display_identities},
    channels,
    messages::{
        MessageError, admission, authors::AuthorIdentities, check_visibility, history, mentions,
        no_store_json, reactions, reject_dm_topics_scoped,
    },
};

#[cfg(test)]
mod measurement;
#[cfg(test)]
pub(in crate::messages) mod reference;

// At W >= the mutation floor, only Creates followed W. Topic summaries can
// therefore be rewound by removing their live suffix. Find each Topic's last
// position at W before applying the exclusive page boundary.
// Bound both ends of the active Topic range so a Generic plan can index it.
// The main range uses the partial index for live Messages without a Topic.
pub(in crate::messages) fn page_sql() -> String {
    page_sql_in_direction(false)
}

pub(in crate::messages) fn page_sql_in_direction(newer: bool) -> String {
    let order = if newer { "ASC" } else { "DESC" };
    let range = |position: &str, bigint: &str| {
        if newer {
            format!("{position} > $6{bigint} AND {position} <= $5{bigint}")
        } else {
            format!("{position} <= LEAST($5{bigint}, $6{bigint} - 1)")
        }
    };
    let sql = format!(
        r#"
WITH access AS MATERIALIZED (SELECT ({}) AS visible),
channel_counter AS MATERIALIZED (
    SELECT seq FROM channel_message_sequences WHERE organization_id = $1 AND channel_id = $4
        AND (SELECT visible FROM access)
),
unchanged_topics AS (
    SELECT t.id AS topic_id, t.first_seq, t.last_seq, t.last_seq AS current_last_seq, t.message_count, t.name
    FROM topics t
    WHERE t.organization_id = $1 AND t.channel_id = $4 AND $9::uuid IS NULL
        AND {unchanged_range}
        AND (SELECT visible FROM access)
    ORDER BY t.last_seq {order} LIMIT $7
),
topics_to_position AS (
    SELECT t.id, t.first_seq, t.last_seq, t.message_count, t.name
    FROM topics t
    WHERE t.organization_id = $1 AND t.channel_id = $4 AND $9 IS NULL
        AND t.last_seq > $5 AND t.last_seq <= (SELECT seq FROM channel_counter)
        AND t.first_seq <= $5 AND (SELECT visible FROM access)
    UNION ALL
    SELECT t.id, t.first_seq, t.last_seq, t.message_count, t.name
    FROM topics t
    WHERE t.organization_id = $1 AND t.channel_id = $4 AND t.id = $9
        AND t.first_seq <= $5 AND (SELECT visible FROM access)
),
positioned_topics AS (
    SELECT t.id AS topic_id, t.first_seq,
        CASE WHEN t.last_seq <= $5 THEN t.last_seq ELSE (
            SELECT m.seq FROM messages m
            WHERE m.organization_id = $1 AND m.channel_id = $4 AND m.topic_id = t.id
                AND NOT m.deleted AND m.seq <= $5
            ORDER BY m.seq DESC LIMIT 1
        ) END AS last_seq,
        t.last_seq AS current_last_seq, t.message_count, t.name
    FROM topics_to_position t
    OFFSET 0
),
main_messages AS (
    SELECT m.topic_id, m.seq AS first_seq, m.seq AS last_seq,
        m.seq AS current_last_seq, 1::bigint AS message_count, NULL::text AS name
    FROM messages m
    WHERE m.organization_id = $1 AND m.channel_id = $4 AND m.topic_id IS NULL AND NOT m.deleted
        AND {main_range}
        AND NOT $8 AND $9 IS NULL AND (SELECT visible FROM access)
    ORDER BY m.seq {order} LIMIT $7
),
candidates AS (
    SELECT * FROM unchanged_topics
    UNION ALL
    SELECT * FROM positioned_topics WHERE {positioned_range}
    UNION ALL
    SELECT * FROM main_messages
),
page AS (
    SELECT * FROM candidates ORDER BY last_seq {order} LIMIT $7
),
page_positions AS MATERIALIZED (
    SELECT decorated.*
    FROM (
        SELECT array_agg(p) AS rows, array_agg(p.topic_id) AS topic_ids,
            count(p.topic_id) > 0 AS has_topics, count(*) < $7 AS short_page
        FROM page p
    ) batch
    -- Seek once per page. Check equality after the ordered seek so the next
    -- Member's position cannot match when the requested position is absent.
    LEFT JOIN LATERAL (
        SELECT cr.channel_id, cr.member_id, cr.membership_revision, cr.initial_seq,
            cr.snapshot_id, cr.snapshot_has_own
        FROM channel_read_positions cr
        WHERE cr.organization_id = $1 AND (cr.channel_id, cr.member_id) >= ($4, $2)
            AND batch.has_topics
        ORDER BY cr.channel_id, cr.member_id
        LIMIT 1
    ) cr ON cr.channel_id = $4 AND cr.member_id = $2 AND cr.membership_revision = $3
    CROSS JOIN LATERAL (
        SELECT p.*,
            CASE WHEN p.topic_id IS NULL THEN 0 ELSE COALESCE(tr.read_seq, cr.initial_seq, $5) END AS read_seq,
            COALESCE(tr.read_ordinal - tr.read_own_ordinal,
                CASE WHEN p.topic_id IS NOT NULL AND cr.snapshot_id IS NOT NULL AND p.last_seq > cr.initial_seq THEN (
                    SELECT st.total_ordinal - COALESCE(so.own_ordinal, 0)
                    FROM unread_snapshot_totals st
                    LEFT JOIN LATERAL (
                        SELECT own_ordinal FROM unread_snapshot_own so
                        WHERE cr.snapshot_has_own
                            AND (so.organization_id, so.channel_id, so.frontier, so.snapshot_id, so.topic_id, so.member_id)
                                = ($1, $4, cr.initial_seq, cr.snapshot_id, p.topic_id, $2)
                            AND EXISTS (
                                SELECT FROM channel_message_sequences cs
                                WHERE cs.organization_id = $1 AND cs.channel_id = so.channel_id
                                    AND cs.seq > so.frontier
                                OFFSET 0
                            )
                        OFFSET 0
                    ) so ON true
                    WHERE (st.organization_id, st.channel_id, st.frontier, st.snapshot_id, st.topic_id)
                        = ($1, $4, cr.initial_seq, cr.snapshot_id, p.topic_id)
                        -- Correlate the counter checks to each snapshot row so
                        -- both tables use full-key lookups even at small sizes.
                        -- The Topic's last_seq already puts the counter past the frontier.
                        AND EXISTS (
                            SELECT FROM channel_message_sequences cs
                            WHERE cs.organization_id = $1 AND cs.channel_id = st.channel_id
                                AND cs.seq > st.frontier
                            OFFSET 0
                        )
                ) END, 0) AS read_other_ordinal
        FROM unnest(batch.rows) p(topic_id uuid, first_seq bigint, last_seq bigint, current_last_seq bigint,
            message_count bigint, name text)
        -- Fetch the short page's keys together so a small relation is visited
        -- once. A full page uses a separate unique lookup for each Topic.
        -- Start the short lookup at the first key in primary-key order.
        LEFT JOIN (
            SELECT tr.topic_id, tr.read_seq, tr.read_ordinal, tr.read_own_ordinal
            FROM topic_read_positions tr
            WHERE batch.short_page AND cr.channel_id IS NOT NULL
                AND tr.organization_id = $1 AND tr.channel_id = $4 AND tr.member_id = $2
                AND (tr.channel_id, tr.member_id, tr.topic_id) >= ($4, $2, (
                    SELECT k.topic_id FROM unnest(batch.topic_ids) k(topic_id)
                    WHERE k.topic_id IS NOT NULL
                    ORDER BY k.topic_id LIMIT 1
                ))
                AND tr.topic_id = ANY(batch.topic_ids)
            ORDER BY tr.topic_id
            LIMIT cardinality(batch.topic_ids)
        ) explicit ON explicit.topic_id = p.topic_id
        LEFT JOIN LATERAL (
            SELECT explicit.read_seq, explicit.read_ordinal, explicit.read_own_ordinal WHERE batch.short_page
            UNION ALL
            SELECT tr.read_seq, tr.read_ordinal, tr.read_own_ordinal
            FROM topic_read_positions tr
            WHERE NOT batch.short_page AND cr.channel_id IS NOT NULL
                AND (tr.organization_id, tr.channel_id, tr.member_id, tr.topic_id) = ($1, $4, $2, p.topic_id)
            LIMIT 1
        ) tr ON true
        OFFSET 0
    ) decorated
)
SELECT access.visible, $5 AS as_of_seq, p.first_seq, p.last_seq,
    p.message_count - tail.message_count AS message_count, p.read_seq,
    CASE WHEN p.last_seq IS NOT NULL THEN GREATEST(uc.unread_count, 0) END AS unread_count,
    uc.unread_count < 0 AS count_drift, mc.mention_unread_count, p.name,
    m.id, m.channel_id, m.seq, m.version, m.deleted, m.client_message_id, m.reactions_version,
    m.sender, m.body, m.topic_id, m.reply_to_id AS reply_to, m.reply_root_id,
    to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
    to_char(m.edited_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS edited_at
FROM access LEFT JOIN page_positions p ON true
CROSS JOIN LATERAL (
    SELECT count(*) AS message_count, count(*) FILTER (WHERE m.sender <> $2) AS unread_count
    FROM messages m
    WHERE p.current_last_seq > $5 AND m.organization_id = $1 AND m.channel_id = $4
        AND m.topic_id = p.topic_id AND NOT m.deleted AND m.seq > $5 AND m.seq <= p.current_last_seq
) tail
-- When p.last_seq > read_seq, every live Message above W is also above read_seq.
-- The #519 A3 identity at the snapshot counter can then subtract that entire suffix.
CROSS JOIN LATERAL (
    SELECT CASE WHEN p.topic_id IS NULL OR p.last_seq <= p.read_seq THEN 0 ELSE
        (SELECT (COALESCE(sum(k.appended) FILTER (WHERE k.member_id = '00000000-0000-0000-0000-000000000000'), 0)
              - COALESCE(sum(k.appended) FILTER (WHERE k.member_id = $2), 0))::bigint
         FROM message_append_counts k WHERE k.organization_id = $1 AND k.channel_id = $4
            AND k.scope_id = p.topic_id AND k.member_id IN ('00000000-0000-0000-0000-000000000000', $2))
        - p.read_other_ordinal
        + (SELECT COALESCE(sum(x.delta), 0) FROM message_count_corrections x
           WHERE x.organization_id = $1 AND x.channel_id = $4 AND x.scope_id = p.topic_id
             AND x.seq > p.read_seq AND x.seq <= (SELECT seq FROM channel_counter) AND x.sender <> $2)
        - tail.unread_count
    END AS unread_count
    OFFSET 0
) uc
CROSS JOIN LATERAL (
    SELECT count(*) AS mention_unread_count
    FROM message_mentions mm
    WHERE mm.organization_id = $1 AND mm.member_id = $2 AND mm.channel_id = $4
        AND mm.topic_id = p.topic_id AND mm.seq > p.read_seq AND mm.seq <= $5 AND mm.counted
) mc
LEFT JOIN LATERAL (
    SELECT * FROM messages m WHERE m.organization_id = $1 AND m.channel_id = $4 AND m.seq = p.last_seq
    OFFSET 0
) m ON true
ORDER BY p.last_seq {order}
"#,
        channels::member_visibility_sql(false),
        unchanged_range = range("t.last_seq", "::bigint"),
        main_range = range("m.seq", ""),
        positioned_range = range("last_seq", ""),
    );
    mentions::page_sql(&sql, &format!("p.last_seq {order}"))
}

struct Projection {
    window: history::Window,
    items: Vec<TimelineItem>,
    has_more: bool,
}

async fn read<T>(
    state: &AppState,
    auth: &Auth,
    channel: Uuid,
    query: ListProjectionQuery,
    topics_only: bool,
    topic: Option<Uuid>,
    finish: impl AsyncFnOnce(&mut sqlx::PgConnection, Projection) -> Result<T, MessageError>,
) -> Result<T, MessageError> {
    query.validate()?;
    let snapshot = history::prepare_snapshot(
        state,
        auth,
        channel,
        query.history_generation,
        query.as_of_seq,
        async |_| Ok(()),
        async |tx: &mut sqlx::PgConnection, window| {
            let projection =
                read_page(tx, auth, channel, &query, topics_only, topic, window).await?;
            finish(tx, projection).await
        },
    )
    .await?;
    if topics_only || topic.is_some() {
        reject_dm_topics_scoped(state, auth, channel).await?;
    }
    admission::within_work_deadline(snapshot).await
}

async fn read_page(
    tx: &mut sqlx::PgConnection,
    auth: &Auth,
    channel: Uuid,
    query: &ListProjectionQuery,
    topics_only: bool,
    topic: Option<Uuid>,
    window: history::Window,
) -> Result<Projection, MessageError> {
    let organization = auth.identity.organization.organization_id;
    let newer = query.after_position.is_some();
    let limit = query.page_limit();
    let sql = if newer {
        page_sql_in_direction(true)
    } else {
        page_sql()
    };
    let rows = sqlx::query(&sql)
        // Repeated reads otherwise select a much slower generic plan (#326).
        .persistent(false)
        .bind(organization)
        .bind(auth.identity.member.id)
        .bind(auth.membership_revision)
        .bind(channel)
        .bind(window.as_of_seq)
        .bind(query.after_position.or(query.before_position))
        .bind(i64::from(limit) + 1)
        .bind(topics_only)
        .bind(topic)
        .fetch_all(&mut *tx)
        .await?;
    let mut page = decode_page(window, &rows, limit, newer)?;
    reactions::read::hydrate(
        tx,
        organization,
        auth.identity.member.id,
        page.items.iter_mut().map(|item| match item {
            TimelineItem::Message { message } => message,
            TimelineItem::Topic { topic } => &mut topic.latest_message,
        }),
    )
    .await?;
    Ok(page)
}

fn decode_page(
    window: history::Window,
    rows: &[sqlx::postgres::PgRow],
    limit: u16,
    newer: bool,
) -> Result<Projection, MessageError> {
    let first = rows
        .first()
        .ok_or(crate::database::InternalError::Invariant)?;
    check_visibility(first.try_get::<Option<bool>, _>("visible")?)?;
    let mut items = Vec::new();
    for row in rows {
        if row.try_get::<Option<Uuid>, _>("id")?.is_none() {
            continue;
        }
        if row.try_get::<bool, _>("count_drift")? {
            tracing::error!(target: "fukulow", event = "unread_count_drift");
        }
        let message = reactions::read::message_with_version(row)?;
        items.push(match message.topic_id {
            None => TimelineItem::Message { message },
            Some(id) => TimelineItem::Topic {
                topic: TopicSummary {
                    id,
                    name: row.try_get("name")?,
                    first_seq: row.try_get("first_seq")?,
                    last_seq: row.try_get("last_seq")?,
                    message_count: row.try_get("message_count")?,
                    read_seq: row.try_get("read_seq")?,
                    unread_count: row.try_get("unread_count")?,
                    mention_unread_count: row.try_get("mention_unread_count")?,
                    latest_message: message,
                },
            },
        });
    }
    let has_more = items.len() > usize::from(limit);
    items.truncate(usize::from(limit));
    if !newer {
        items.reverse();
    }
    Ok(Projection {
        window,
        items,
        has_more,
    })
}

pub(in crate::messages) async fn read_timeline<T>(
    state: &AppState,
    auth: &Auth,
    channel: Uuid,
    query: ListProjectionQuery,
    finish: impl AsyncFnOnce(&mut sqlx::PgConnection, TimelineProjection) -> Result<T, MessageError>,
) -> Result<T, MessageError> {
    read(state, auth, channel, query, false, None, async |tx, p| {
        finish(tx, p.into()).await
    })
    .await
}

pub(in crate::messages) async fn read_initial_page(
    tx: &mut sqlx::PgConnection,
    auth: &Auth,
    channel: Uuid,
    history_generation: Option<Uuid>,
) -> Result<TimelineProjection, MessageError> {
    let window = history::page(
        tx,
        auth.identity.organization.organization_id,
        channel,
        history_generation,
        None,
    )
    .await?;
    let query = ListProjectionQuery {
        history_generation,
        ..Default::default()
    };
    Ok(read_page(tx, auth, channel, &query, false, None, window)
        .await?
        .into())
}

impl From<Projection> for TimelineProjection {
    fn from(projection: Projection) -> Self {
        Self {
            history_generation: projection.window.generation,
            as_of_seq: projection.window.as_of_seq,
            observed_seq: projection.window.observed_seq,
            items: projection.items,
            has_more: projection.has_more,
        }
    }
}

/// Main timeline projection at a fixed W. Topic Messages are represented once by their summary.
#[utoipa::path(get, path = "/api/v1/orgs/{org}/channels/{id}/timeline",
    params(("org" = Uuid, Path), ("id" = Uuid, Path), ListProjectionQuery),
    security(("cookie" = []), ("bearer" = [])),
    responses((status = 200, description = "Ascending W-relative positions; initial page fixes W. Continue exclusively with as_of_seq and before_position (older) or after_position (newer); has_more follows the requested direction, older on the initial page; cursor-neutral", body = TimelinePage),
        (status = 400, description = "Invalid Organization id, Channel id, negative/future W, boundary without W, conflicting boundaries, before_position below 1, after_position below 0 or limit outside 1..=200", body = ErrorBody),
        (status = 401, description = "Account Session unavailable", body = ErrorBody),
        (status = 409, description = "history_generation_changed for a stale Organization epoch; snapshot_expired for a fixed watermark below the Channel mutation floor; no partial page", body = crate::auth::ErrorBody),
        (status = 404, description = "organization_unavailable or channel not found; private and unknown Channels are identical", body = ErrorBody),
        (status = 503, description = "Projection watermark admission unavailable; Retry-After gives retry seconds", body = ErrorBody,
            headers(("Retry-After" = inline(crate::auth::RetryAfterSeconds), description = "Jittered retry delay in seconds (1 through 5)"))),
        (status = 500, description = "Database failure or commit barrier timeout reading the projection", body = ErrorBody)))]
pub async fn list_timeline(
    State(state): State<AppState>,
    auth: Auth,
    path: Result<Path<(Uuid, Uuid)>, PathRejection>,
    query: Result<Query<ListProjectionQuery>, QueryRejection>,
) -> Result<Response, MessageError> {
    let Path((_, channel)) = path.map_err(|_| MessageError::InvalidInput)?;
    let Query(query) = query.map_err(|_| MessageError::InvalidInput)?;
    let organization = auth.identity.organization.organization_id;
    let page = read_timeline(&state, &auth, channel, query, async |tx, projection| {
        let identities = if projection.items.is_empty() {
            Vec::new()
        } else {
            // The authorized page proves which senders are readable in this snapshot.
            display_identities(tx, organization, &projection.senders()).await?
        };
        Ok(TimelinePage {
            projection,
            authors: AuthorIdentities { identities },
        })
    })
    .await?;
    Ok(no_store_json(page))
}

/// Topic summaries as of W, ordered by their W-relative latest activity.
#[utoipa::path(get, path = "/api/v1/orgs/{org}/channels/{id}/topics",
    params(("org" = Uuid, Path), ("id" = Uuid, Path), ListProjectionQuery),
    security(("cookie" = []), ("bearer" = [])),
    responses((status = 200, description = "Ascending W-relative Topic summaries; initial page fixes W. Continue exclusively with as_of_seq and before_position (older) or after_position (newer); has_more follows the requested direction, older on the initial page; cursor-neutral", body = TopicPage),
        (status = 400, description = "Invalid Organization id, Channel id, negative/future W, boundary without W, conflicting boundaries, before_position below 1, after_position below 0, limit outside 1..=200, or Topics in a DM", body = ErrorBody),
        (status = 401, description = "Account Session unavailable", body = ErrorBody),
        (status = 409, description = "history_generation_changed for a stale Organization epoch; snapshot_expired for a fixed watermark below the Channel mutation floor; no partial page", body = crate::auth::ErrorBody),
        (status = 404, description = "organization_unavailable or channel not found", body = ErrorBody),
        (status = 503, description = "Projection watermark admission unavailable; Retry-After gives retry seconds", body = ErrorBody,
            headers(("Retry-After" = inline(crate::auth::RetryAfterSeconds), description = "Jittered retry delay in seconds (1 through 5)"))),
        (status = 500, description = "Database failure or barrier timeout listing Topics", body = ErrorBody)))]
pub async fn list_topics(
    State(state): State<AppState>,
    auth: Auth,
    path: Result<Path<(Uuid, Uuid)>, PathRejection>,
    query: Result<Query<ListProjectionQuery>, QueryRejection>,
) -> Result<Response, MessageError> {
    let Path((_, channel)) = path.map_err(|_| MessageError::InvalidInput)?;
    let Query(query) = query.map_err(|_| MessageError::InvalidInput)?;
    let p = read(&state, &auth, channel, query, true, None, async |_, p| {
        Ok(p)
    })
    .await?;
    let topics = p
        .items
        .into_iter()
        .filter_map(|i| match i {
            TimelineItem::Topic { topic } => Some(topic),
            _ => None,
        })
        .collect();
    Ok(no_store_json(TopicPage {
        history_generation: p.window.generation,
        as_of_seq: p.window.as_of_seq,
        observed_seq: p.window.observed_seq,
        topics,
        has_more: p.has_more,
    }))
}

/// Current bounded baseline for a Topic first encountered through live delivery.
#[utoipa::path(get, path = "/api/v1/orgs/{org}/channels/{id}/topics/{topic_id}",
    params(("org" = Uuid, Path), ("id" = Uuid, Path), ("topic_id" = Uuid, Path), fukulow_api::HistoryQuery),
    security(("cookie" = []), ("bearer" = [])),
    responses((status = 200, description = "One absolute Topic baseline as of a barrier-protected W; cursor-neutral", body = TopicSummaryResponse),
        (status = 400, description = "Invalid Organization id, Channel id or Topic id", body = ErrorBody),
        (status = 401, description = "Account Session unavailable", body = ErrorBody),
        (status = 409, description = "history_generation_changed for a stale Organization epoch; snapshot_expired for a fixed watermark below the Channel mutation floor; no partial page", body = crate::auth::ErrorBody),
        (status = 404, description = "organization_unavailable, channel not found or topic_not_found; unknown and foreign Topics are identical", body = ErrorBody),
        (status = 503, description = "Projection watermark admission unavailable; Retry-After gives retry seconds", body = ErrorBody,
            headers(("Retry-After" = inline(crate::auth::RetryAfterSeconds), description = "Jittered retry delay in seconds (1 through 5)"))),
        (status = 500, description = "Database failure or barrier timeout reading the Topic summary", body = ErrorBody)))]
pub async fn topic_summary(
    State(state): State<AppState>,
    auth: Auth,
    path: Result<Path<(Uuid, Uuid, Uuid)>, PathRejection>,
    query: Result<Query<fukulow_api::HistoryQuery>, QueryRejection>,
) -> Result<Response, MessageError> {
    let Path((_, channel, topic)) = path.map_err(|_| MessageError::InvalidInput)?;
    let Query(query) = query.map_err(|_| MessageError::InvalidInput)?;
    let p = read(
        &state,
        &auth,
        channel,
        ListProjectionQuery {
            history_generation: query.history_generation,
            as_of_seq: None,
            before_position: None,
            after_position: None,
            limit: Some(1),
        },
        true,
        Some(topic),
        async |_, p| Ok(p),
    )
    .await?;
    let Some(TimelineItem::Topic { topic }) = p.items.into_iter().next() else {
        return Err(MessageError::TopicNotFound);
    };
    Ok(no_store_json(TopicSummaryResponse {
        history_generation: p.window.generation,
        as_of_seq: p.window.as_of_seq,
        observed_seq: p.window.observed_seq,
        topic,
    }))
}
