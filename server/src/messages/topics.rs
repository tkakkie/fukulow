use axum::{
    extract::{
        Path, Query, State,
        rejection::{PathRejection, QueryRejection},
    },
    response::Response,
};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use super::{
    ListMessagesQuery, Message, MessageError, MessagePage, ValidateListMessages,
    authors::AuthorIdentities, history, mentions, no_store_json, page::DirectionalPage,
    reactions::read, reject_dm_topics, row::MESSAGE_COLUMNS, valid_page_limit,
};
use crate::{
    AppState,
    auth::{Auth, ErrorBody},
};

pub(crate) mod projection;
pub use projection::{list_timeline, list_topics, topic_summary};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TopicSummary {
    pub id: Uuid,
    pub name: String,
    pub first_seq: i64,
    /// W-relative display position; unaffected by Messages after the enclosing as_of_seq.
    pub last_seq: i64,
    /// Absolute count at the enclosing as_of_seq, excluding later Messages.
    pub message_count: i64,
    /// Current Member position, independent of the Channel main timeline.
    pub read_seq: i64,
    /// Other senders' Messages above read_seq, bounded by the enclosing as_of_seq.
    pub unread_count: i64,
    /// Messages mentioning the reader above this Topic's read position.
    #[schema(minimum = 0)]
    pub mention_unread_count: i64,
    pub latest_message: Message,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TimelineItem {
    Message { message: Message },
    Topic { topic: TopicSummary },
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct TimelineProjection {
    pub history_generation: Uuid,
    pub as_of_seq: i64,
    /// Committed Channel position observed in the same snapshot as this page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, minimum = 0)]
    pub observed_seq: Option<i64>,
    /// Ascending W-relative positions. Continue older from the first or newer from the last.
    pub items: Vec<TimelineItem>,
    /// More items exist at W in the requested direction (older for the initial page).
    pub has_more: bool,
}

impl TimelineProjection {
    pub(super) fn senders(&self) -> Vec<Uuid> {
        let mut senders: Vec<_> = self
            .items
            .iter()
            .map(|item| match item {
                TimelineItem::Message { message } => message.sender,
                TimelineItem::Topic { topic } => topic.latest_message.sender,
            })
            .collect();
        senders.sort_unstable();
        senders.dedup();
        senders
    }
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct TimelinePage {
    #[serde(flatten)]
    pub projection: TimelineProjection,
    /// Readable display identities for distinct senders represented in this page.
    pub authors: AuthorIdentities,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct TopicPage {
    pub history_generation: Uuid,
    pub as_of_seq: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, minimum = 0)]
    pub observed_seq: Option<i64>,
    /// Ascending W-relative positions. Continue older from the first or newer from the last.
    pub topics: Vec<TopicSummary>,
    /// More Topics exist at W in the requested direction (older for the initial page).
    pub has_more: bool,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct TopicSummaryResponse {
    pub history_generation: Uuid,
    pub as_of_seq: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, minimum = 0)]
    pub observed_seq: Option<i64>,
    pub topic: TopicSummary,
}

/// A fixed immutable-Message projection; never an unfiltered sync-cursor page.
#[derive(Debug, Default, Serialize, Deserialize, IntoParams, ToSchema)]
#[into_params(parameter_in = Query)]
pub struct ListProjectionQuery {
    pub history_generation: Option<Uuid>,
    /// Omit on the initial page to choose W under the commit barrier; future W is invalid.
    #[param(minimum = 0)]
    #[schema(minimum = 0)]
    pub as_of_seq: Option<i64>,
    /// Exclusive older W-relative position. Requires as_of_seq and excludes after_position.
    /// Use the position returned at W; never use a live-moved position.
    #[param(minimum = 1)]
    #[schema(minimum = 1)]
    pub before_position: Option<i64>,
    /// Exclusive newer W-relative position. Requires as_of_seq and excludes before_position.
    /// Use the position returned at W; never use a live-moved position.
    #[param(minimum = 0)]
    #[schema(minimum = 0)]
    pub after_position: Option<i64>,
    #[param(minimum = 1, maximum = 200, default = 50)]
    #[schema(minimum = 1, maximum = 200)]
    pub limit: Option<u16>,
}

impl ListProjectionQuery {
    fn page_limit(&self) -> u16 {
        self.limit.unwrap_or(50)
    }

    fn validate(&self) -> Result<u16, MessageError> {
        let limit = self.page_limit();
        if !valid_page_limit(limit)
            || self.as_of_seq.is_some_and(|w| w < 0)
            || self.before_position.is_some_and(|p| p < 1)
            || self.after_position.is_some_and(|p| p < 0)
            || (self.before_position.is_some() && self.after_position.is_some())
            || (self.before_position.or(self.after_position).is_some() && self.as_of_seq.is_none())
        {
            return Err(MessageError::InvalidInput);
        }
        Ok(limit)
    }
}

pub(super) fn valid_name(name: &str) -> bool {
    !name.is_empty() && !name.contains('\0') && name.trim() == name && name.chars().count() <= 60
}

pub(super) async fn find(
    tx: &mut sqlx::PgConnection,
    organization: Uuid,
    channel: Uuid,
    id: Option<Uuid>,
    name: Option<&str>,
) -> Result<Option<Uuid>, sqlx::Error> {
    let sql = if id.is_some() {
        "SELECT id FROM topics WHERE organization_id=$1 AND channel_id=$2 AND id=$3 AND $4::text IS NULL"
    } else {
        "SELECT id FROM topics WHERE organization_id=$1 AND channel_id=$2 AND $3::uuid IS NULL AND name_key=lower($4 COLLATE \"C\")"
    };
    sqlx::query_scalar(sql)
        .bind(organization)
        .bind(channel)
        .bind(id)
        .bind(name)
        .fetch_optional(tx)
        .await
}

pub(super) async fn join(
    connection: &mut sqlx::PgConnection,
    organization: Uuid,
    channel: Uuid,
    seq: Option<i64>,
    name: Option<&str>,
) -> Result<Option<Uuid>, sqlx::Error> {
    let Some(name) = name else { return Ok(None) };
    sqlx::query(
        "INSERT INTO topics (organization_id, channel_id, id, name, first_seq, last_seq, message_count) \
         VALUES ($1, $2, $3, $4, $5, $5, CASE WHEN $5::bigint IS NULL THEN 0 ELSE 1 END) ON CONFLICT (organization_id, channel_id, name_key) DO NOTHING",
    ).bind(organization).bind(channel).bind(Uuid::new_v4()).bind(name).bind(seq)
        .execute(&mut *connection).await?;
    sqlx::query_scalar("SELECT id FROM topics WHERE organization_id = $1 AND channel_id = $2 AND name_key = lower($3 COLLATE \"C\")")
        .bind(organization).bind(channel).bind(name).fetch_one(connection).await.map(Some)
}

pub(super) async fn record(
    connection: &mut sqlx::PgConnection,
    organization: Uuid,
    topic: Option<Uuid>,
    seq: i64,
) -> Result<(), sqlx::Error> {
    if let Some(topic) = topic {
        // A new Topic already includes its first Message; the Channel counter lock
        // serializes subsequent updates, and failed/duplicate sends roll back both.
        sqlx::query(
            "UPDATE topics SET first_seq = COALESCE(first_seq, $3), last_seq = $3, message_count = message_count + 1 \
                     WHERE organization_id = $1 AND id = $2 AND last_seq IS DISTINCT FROM $3",
        )
        .bind(organization)
        .bind(topic)
        .bind(seq)
        .execute(connection)
        .await?;
    }
    Ok(())
}

pub(super) async fn repair_after_move(
    tx: &mut sqlx::PgConnection,
    organization: Uuid,
    channel: Uuid,
    source: Option<Uuid>,
    destination: Uuid,
    count: i64,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE topics t SET message_count = t.message_count + CASE WHEN t.id=$4 THEN $5 ELSE -$5 END, \
           first_seq = (SELECT seq FROM messages m WHERE m.organization_id=$1 AND m.channel_id=$2 \
                        AND m.topic_id=t.id AND NOT m.deleted ORDER BY seq LIMIT 1), \
           last_seq = (SELECT seq FROM messages m WHERE m.organization_id=$1 AND m.channel_id=$2 \
                       AND m.topic_id=t.id AND NOT m.deleted ORDER BY seq DESC LIMIT 1) \
         WHERE t.organization_id=$1 AND t.channel_id=$2 AND t.id IN ($3,$4)",
    )
    .bind(organization)
    .bind(channel)
    .bind(source)
    .bind(destination)
    .bind(count)
    .execute(tx)
    .await?;
    Ok(())
}

/// Topic-filtered history is cursor-neutral; use unfiltered GET /messages for gap fill.
#[utoipa::path(get, path = "/api/v1/orgs/{org}/channels/{id}/topics/{topic_id}/messages",
    params(("org" = Uuid, Path), ("id" = Uuid, Path), ("topic_id" = Uuid, Path), ListMessagesQuery),
    security(("cookie" = []), ("bearer" = [])),
    responses((status = 200, description = "Ascending Topic Messages; exclusive after_seq XOR before_seq, default 50/max 200, directional has_more; never advances the sync cursor", body = MessagePage),
        (status = 400, description = "Invalid Organization id, Channel id, Topic id, conflicting cursors or limit", body = ErrorBody),
        (status = 401, description = "Account Session unavailable", body = ErrorBody),
        (status = 409, description = "history_generation_changed for a stale Organization epoch; snapshot_expired for a fixed watermark below the Channel mutation floor; no partial page", body = crate::auth::ErrorBody),
        (status = 404, description = "organization_unavailable, channel not found or topic_not_found; foreign and unknown Topics are identical", body = ErrorBody),
        (status = 503, description = "Projection watermark admission unavailable; Retry-After gives retry seconds", body = ErrorBody,
            headers(("Retry-After" = inline(crate::auth::RetryAfterSeconds), description = "Jittered retry delay in seconds (1 through 5)"))),
        (status = 500, description = "Database failure or barrier timeout reading Topic history", body = ErrorBody)))]
pub async fn topic_history(
    State(state): State<AppState>,
    auth: Auth,
    path: Result<Path<(Uuid, Uuid, Uuid)>, PathRejection>,
    query: Result<Query<ListMessagesQuery>, QueryRejection>,
) -> Result<Response, MessageError> {
    let Path((_, channel, topic)) = path.map_err(|_| MessageError::InvalidInput)?;
    let Query(query) = query.map_err(|_| MessageError::InvalidInput)?;
    let limit = query.validate()?;
    let organization = auth.identity.organization.organization_id;
    let snapshot = history::prepare_snapshot(
        &state,
        &auth,
        channel,
        query.history_generation,
        query.as_of_seq,
        async |tx| reject_dm_topics(tx, organization, channel).await,
        async |tx: &mut sqlx::PgConnection, window| {
            let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM topics WHERE organization_id = $1 AND channel_id = $2 AND id = $3)")
                .bind(organization).bind(channel).bind(topic).fetch_one(&mut *tx).await?;
            if !exists {
                return Err(MessageError::TopicNotFound);
            }
            let page = DirectionalPage::new(&query, limit);
            let (comparison, order) = if page.ascending {
                (">", "ASC")
            } else {
                ("<=", "DESC")
            };
            let sql = format!(
                "SELECT {columns}, reactions_version \
                FROM messages WHERE organization_id = $1 AND channel_id = $2 AND topic_id = $3 AND seq {comparison} $4 AND seq <= $6 \
                ORDER BY seq {order} LIMIT $5",
                columns = MESSAGE_COLUMNS.as_str(),
            );
            let sql = mentions::page_sql(&sql, &format!("p.seq {order}"));
            let messages = sqlx::query(&sql)
                .bind(organization)
                .bind(channel)
                .bind(topic)
                .bind(page.cursor)
                .bind(page.fetch_limit())
                .bind(window.as_of_seq)
                .try_map(|row| read::message_with_version(&row))
                .fetch_all(&mut *tx)
                .await?;
            let (mut messages, has_more) = page.finish(messages);
            read::hydrate(tx, organization, auth.identity.member.id, messages.iter_mut()).await?;
            Ok(no_store_json(MessagePage {
                history_generation: window.generation,
                as_of_seq: window.as_of_seq,
                observed_seq: Some(window.observed_seq),
                messages,
                has_more,
            }))
        },
    )
    .await?;
    snapshot.await
}
