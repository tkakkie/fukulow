use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::{
    auth::member_queries,
    channels,
    messages::{Message, mentions, message_from_row, row::REPLAY_MESSAGE_COLUMNS},
};

use super::{Owner, Position, SavedMessageIds, Target};

pub(super) async fn current(tx: &mut PgConnection, owner: Owner) -> Result<bool, sqlx::Error> {
    let sql = format!(
        "SELECT EXISTS ({})",
        member_queries::current_member_sql(false)
    );
    sqlx::query_scalar(&sql)
        .bind(owner.organization)
        .bind(owner.member)
        .bind(owner.revision)
        .fetch_one(tx)
        .await
}

pub(super) async fn target_state(
    tx: &mut PgConnection,
    owner: Owner,
    target: Target,
) -> Result<Option<(Option<bool>,)>, sqlx::Error> {
    let sql = format!(
        "SELECT CASE WHEN visible THEN (
             SELECT deleted FROM messages WHERE organization_id=$1 AND channel_id=$4 AND id=$5
         ) END FROM ({}) access",
        channels::member_visibility_sql(false),
    );
    sqlx::query_as(&sql)
        .bind(owner.organization)
        .bind(owner.member)
        .bind(owner.revision)
        .bind(target.channel)
        .bind(target.message)
        .fetch_optional(tx)
        .await
}

pub(super) async fn lock_owner(tx: &mut PgConnection, owner: Owner) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO saved_message_owners (organization_id, member_id)
         VALUES ($1, $2) ON CONFLICT DO NOTHING",
    )
    .bind(owner.organization)
    .bind(owner.member)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "SELECT 1 FROM saved_message_owners WHERE organization_id=$1 AND member_id=$2 FOR UPDATE",
    )
    .bind(owner.organization)
    .bind(owner.member)
    .fetch_one(tx)
    .await?;
    Ok(())
}

pub(super) async fn prune_deleted(tx: &mut PgConnection, owner: Owner) -> Result<(), sqlx::Error> {
    sqlx::query(
        "DELETE FROM saved_messages s USING messages m
         WHERE s.organization_id=$1 AND s.member_id=$2
           AND m.organization_id=s.organization_id AND m.channel_id=s.channel_id
           AND m.id=s.message_id AND m.deleted",
    )
    .bind(owner.organization)
    .bind(owner.member)
    .execute(tx)
    .await?;
    Ok(())
}

pub(super) async fn usage(
    tx: &mut PgConnection,
    owner: Owner,
    message: Uuid,
) -> Result<(i64, bool), sqlx::Error> {
    sqlx::query_as(
        "SELECT count(*), COALESCE(bool_or(message_id=$3), false) FROM saved_messages
         WHERE organization_id=$1 AND member_id=$2",
    )
    .bind(owner.organization)
    .bind(owner.member)
    .bind(message)
    .fetch_one(tx)
    .await
}

pub(super) async fn insert(
    tx: &mut PgConnection,
    owner: Owner,
    target: Target,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO saved_messages (organization_id, member_id, channel_id, message_id)
         VALUES ($1, $2, $3, $4)",
    )
    .bind(owner.organization)
    .bind(owner.member)
    .bind(target.channel)
    .bind(target.message)
    .execute(tx)
    .await?;
    Ok(())
}

pub(super) async fn remove(
    tx: &mut PgConnection,
    owner: Owner,
    target: Target,
) -> Result<bool, sqlx::Error> {
    let sql = format!(
        "WITH actor AS MATERIALIZED ({}), removed AS (
            DELETE FROM saved_messages WHERE organization_id=$1 AND member_id=$2
              AND channel_id=$4 AND message_id=$5 AND EXISTS (SELECT FROM actor)
         ) SELECT EXISTS (SELECT FROM actor)",
        member_queries::current_member_sql(false),
    );
    sqlx::query_scalar(&sql)
        .bind(owner.organization)
        .bind(owner.member)
        .bind(owner.revision)
        .bind(target.channel)
        .bind(target.message)
        .fetch_one(tx)
        .await
}

// Limit the scope lookup to the caller's saved Channels in this transaction snapshot.
pub(super) async fn owned_channels(
    tx: &mut PgConnection,
    owner: Owner,
) -> Result<Vec<Uuid>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT DISTINCT channel_id FROM saved_messages WHERE organization_id=$1 AND member_id=$2",
    )
    .bind(owner.organization)
    .bind(owner.member)
    .fetch_all(tx)
    .await
}

pub(super) async fn remove_unavailable(
    tx: &mut PgConnection,
    owner: Owner,
) -> Result<Option<i64>, sqlx::Error> {
    let scopes = channels::search_scopes_sql(Some(
        "ARRAY(SELECT DISTINCT channel_id FROM saved_messages WHERE organization_id=$1 AND member_id=$2)",
    ));
    // Scope, Membership and the deleted flag are evaluated in one statement
    // snapshot acquired after the owner lock.
    let sql = format!(
        "WITH scope AS MATERIALIZED ({scopes}), removed AS (
            DELETE FROM saved_messages s USING messages m
            WHERE s.organization_id=$1 AND s.member_id=$2
              AND m.organization_id=s.organization_id AND m.channel_id=s.channel_id
              AND m.id=s.message_id AND EXISTS (SELECT FROM scope)
              AND (m.deleted OR NOT EXISTS (SELECT FROM scope WHERE id=s.channel_id))
            RETURNING 1
         ) SELECT count(*) FROM removed HAVING EXISTS (SELECT FROM scope)",
    );
    sqlx::query_scalar(&sql)
        .bind(owner.organization)
        .bind(owner.member)
        .bind(owner.revision)
        .fetch_optional(tx)
        .await
}

const AVAILABILITY: &str =
    "SELECT s.message_id, s.saved_at, NOT m.deleted AND s.channel_id=ANY($3) AS visible
     FROM saved_messages s JOIN messages m
       ON m.organization_id=s.organization_id AND m.channel_id=s.channel_id AND m.id=s.message_id
     WHERE s.organization_id=$1 AND s.member_id=$2";

pub(super) async fn ids(
    tx: &mut PgConnection,
    owner: Owner,
    channels: &[Uuid],
) -> Result<SavedMessageIds, sqlx::Error> {
    let sql = format!(
        "SELECT COALESCE(array_agg(message_id ORDER BY saved_at DESC, message_id DESC)
            FILTER (WHERE visible), '{{}}'), count(*) FILTER (WHERE NOT visible)
         FROM ({AVAILABILITY}) availability",
    );
    let (message_ids, unavailable_count) = sqlx::query_as(&sql)
        .bind(owner.organization)
        .bind(owner.member)
        .bind(channels)
        .fetch_one(tx)
        .await?;
    Ok(SavedMessageIds {
        message_ids,
        unavailable_count,
    })
}

pub(super) async fn unavailable_count(
    tx: &mut PgConnection,
    owner: Owner,
    channels: &[Uuid],
) -> Result<i64, sqlx::Error> {
    let sql = format!("SELECT count(*) FROM ({AVAILABILITY}) availability WHERE NOT visible");
    sqlx::query_scalar(&sql)
        .bind(owner.organization)
        .bind(owner.member)
        .bind(channels)
        .fetch_one(tx)
        .await
}

pub(super) async fn page_items(
    tx: &mut PgConnection,
    owner: Owner,
    channels: &[Uuid],
    position: Option<Position>,
    limit: i64,
) -> Result<Vec<(String, Message)>, sqlx::Error> {
    let (at, id) = position
        .map(|position| (position.saved_at, position.message_id))
        .unzip();
    let sql = mentions::page_sql(
        &format!(
            "SELECT {columns}, s.saved_at AS saved_order,
                 to_char(s.saved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS saved_at
             FROM saved_messages s JOIN messages m
               ON m.organization_id=s.organization_id AND m.channel_id=s.channel_id AND m.id=s.message_id
             WHERE s.organization_id=$1 AND s.member_id=$2 AND s.channel_id=ANY($3) AND NOT m.deleted
               AND ($4::text IS NULL OR (s.saved_at, s.message_id) < ($4::text::timestamptz, $5))
             ORDER BY s.saved_at DESC, s.message_id DESC LIMIT $6",
            columns = REPLAY_MESSAGE_COLUMNS.as_str(),
        ),
        "p.saved_order DESC, p.id DESC",
    );
    let rows = sqlx::query(&sql)
        .bind(owner.organization)
        .bind(owner.member)
        .bind(channels)
        .bind(at)
        .bind(id)
        .bind(limit)
        .fetch_all(tx)
        .await?;
    rows.iter()
        .map(|row| Ok((row.try_get("saved_at")?, message_from_row(row)?)))
        .collect()
}
