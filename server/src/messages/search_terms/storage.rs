//! Scoped storage for the Search term maintenance pass.

use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use uuid::Uuid;

use super::Failure;

pub(super) const TERM_PAGE: i64 = 512;
const MESSAGE_PAGE: i64 = 32;
pub(super) const WRITE_PAGE: usize = 4096;

pub(super) const WALK: &str = include_str!("term_walk.sql");
// Check the byte length before examining a potentially oversized TOAST value.
const BODY: &str = "CASE WHEN NOT deleted AND octet_length(body) <= 16000
                        THEN CASE WHEN char_length(body) <= 4000 THEN body END END";

#[derive(sqlx::FromRow)]
pub(super) struct MessageRow {
    pub(super) id: Uuid,
    pub(super) channel_id: Uuid,
    pub(super) created_at: String,
    pub(super) body: Option<String>,
    pub(super) deleted: bool,
}

#[derive(sqlx::FromRow)]
pub(super) struct TermRow {
    pub(super) channel_id: Uuid,
    pub(super) message_id: Uuid,
    pub(super) term: String,
    pub(super) created_at: String,
}

pub(super) async fn snapshot(
    pool: &PgPool,
    org: Uuid,
) -> Result<Transaction<'static, Postgres>, Failure> {
    let mut tx = pool
        .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .await?;
    sqlx::query(
        "SELECT set_config('lock_timeout', '1s', true),
                set_config('statement_timeout', '15min', true),
                set_config('work_mem', '4MB', true),
                set_config('jit', 'off', true),
                set_config('enable_indexscan', 'on', true),
                set_config('enable_seqscan', 'off', true),
                set_config('enable_bitmapscan', 'off', true)",
    )
    .execute(&mut *tx)
    .await?;
    scope(&mut tx, org).await?;
    match crate::auth::organizations::generation(&mut tx, org).await {
        Ok(_) => Ok(tx),
        Err(sqlx::Error::RowNotFound) => Err(Failure::UnknownOrganization),
        Err(error) => Err(error.into()),
    }
}

async fn scope(tx: &mut PgConnection, org: Uuid) -> Result<(), sqlx::Error> {
    crate::database::set_organization(tx, org).await?;
    sqlx::query(
        "SELECT set_config('DateStyle', 'ISO, YMD', true),
                set_config('TimeZone', 'UTC', true),
                set_config('log_parameter_max_length_on_error', '0', true)",
    )
    .execute(tx)
    .await?;
    Ok(())
}

pub(super) async fn declare_terms(tx: &mut PgConnection, org: Uuid) -> Result<(), sqlx::Error> {
    sqlx::query(&format!("DECLARE repair_terms NO SCROLL CURSOR FOR {WALK}"))
        .bind(org)
        .bind(TERM_PAGE)
        .execute(tx)
        .await?;
    Ok(())
}

pub(super) async fn terms(tx: &mut PgConnection) -> Result<Vec<TermRow>, sqlx::Error> {
    sqlx::query_as(&format!("FETCH FORWARD {TERM_PAGE} FROM repair_terms"))
        .fetch_all(tx)
        .await
}

pub(super) async fn messages(
    tx: &mut PgConnection,
    org: Uuid,
    after: Option<Uuid>,
) -> Result<Vec<MessageRow>, sqlx::Error> {
    let lower_bound = if after.is_some() { " AND id > $3" } else { "" };
    let sql = format!(
        "SELECT id, channel_id, created_at::text, deleted, {BODY} AS body
         FROM public.messages WHERE organization_id = $1{lower_bound}
         ORDER BY id LIMIT $2"
    );
    let mut query = sqlx::query_as(&sql).bind(org).bind(MESSAGE_PAGE);
    if let Some(after) = after {
        query = query.bind(after);
    }
    query.fetch_all(tx).await
}

pub(super) async fn lock(
    pool: &PgPool,
    org: Uuid,
    channel: Uuid,
) -> Result<Transaction<'static, Postgres>, sqlx::Error> {
    let mut tx = pool
        .begin_with("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE")
        .await?;
    sqlx::query(
        "SELECT set_config('statement_timeout', '5s', true),
                set_config('lock_timeout', '3s', true),
                set_config('transaction_timeout', '8s', true),
                set_config('jit', 'off', true),
                set_config('enable_indexscan', 'on', true),
                set_config('enable_seqscan', 'off', true),
                set_config('enable_bitmapscan', 'off', true),
                set_config('enable_tidscan', 'on', true)",
    )
    .execute(&mut *tx)
    .await?;
    scope(&mut tx, org).await?;
    crate::messages::commit::lock_exclusive(&mut tx, org, channel).await?;
    sqlx::query("SET LOCAL lock_timeout = '1s'")
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

pub(super) async fn locked_message(
    tx: &mut PgConnection,
    org: Uuid,
    channel: Uuid,
    id: Uuid,
) -> Result<MessageRow, sqlx::Error> {
    sqlx::query_as(&format!(
        "SELECT id, channel_id, created_at::text, deleted, {BODY} AS body
         FROM public.messages WHERE organization_id = $1 AND channel_id = $2 AND id = $3"
    ))
    .bind(org)
    .bind(channel)
    .bind(id)
    .fetch_one(tx)
    .await
}

pub(super) const OBSOLETE_TIDS: &str =
    "SELECT (SELECT t.ctid::text FROM public.message_search_terms t
             WHERE t.organization_id = $1 AND t.channel_id = $2 AND t.message_id = $3
               AND t.term = key.term AND t.created_at = key.created_at::timestamptz)
     FROM unnest($4::text[], $5::text[]) AS key(term, created_at)";

pub(super) const REMOVE: &str = "DELETE FROM public.message_search_terms
     WHERE organization_id = $1 AND channel_id = $2 AND message_id = $3
       AND ctid = ANY($4::text[]::tid[])";

pub(super) const ENABLE_TID_DELETE: &str = "SET LOCAL enable_indexscan = off";

pub(super) async fn remove(
    tx: &mut PgConnection,
    org: Uuid,
    message: &MessageRow,
    rows: &[TermRow],
) -> Result<u64, sqlx::Error> {
    let terms: Vec<_> = rows.iter().map(|row| row.term.as_str()).collect();
    let dates: Vec<_> = rows.iter().map(|row| row.created_at.as_str()).collect();
    // These tuple IDs are used immediately under the same writer barrier.
    let tids: Vec<Option<String>> = sqlx::query_scalar(OBSOLETE_TIDS)
        .bind(org)
        .bind(message.channel_id)
        .bind(message.id)
        .bind(terms)
        .bind(dates)
        .fetch_all(&mut *tx)
        .await?;
    let tids: Vec<_> = tids.into_iter().flatten().collect();
    if tids.is_empty() {
        return Ok(0);
    }
    // The planner can otherwise scan an entire Channel using the lookup
    // index as a filter. Delete only by the bounded list of exact tuple IDs.
    sqlx::query(ENABLE_TID_DELETE).execute(&mut *tx).await?;
    let removed = sqlx::query(REMOVE)
        .bind(org)
        .bind(message.channel_id)
        .bind(message.id)
        .bind(tids)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    sqlx::query("SET LOCAL enable_indexscan = on")
        .execute(tx)
        .await?;
    Ok(removed)
}

pub(super) const INSERT_MISSING: &str =
    "INSERT INTO public.message_search_terms (organization_id, channel_id, message_id, created_at, term)
     SELECT $1, $2, $3, $4::text::timestamptz, key.term
     FROM unnest($5::text[]) AS key(term)
     WHERE (SELECT 1 FROM public.message_search_terms t
            WHERE t.organization_id = $1 AND t.channel_id = $2 AND t.message_id = $3
              AND t.created_at = $4::text::timestamptz AND t.term = key.term) IS NULL";

pub(super) async fn insert_missing(
    tx: &mut PgConnection,
    org: Uuid,
    message: &MessageRow,
    terms: &[&str],
) -> Result<u64, sqlx::Error> {
    Ok(sqlx::query(INSERT_MISSING)
        .bind(org)
        .bind(message.channel_id)
        .bind(message.id)
        .bind(&message.created_at)
        .bind(terms)
        .execute(tx)
        .await?
        .rows_affected())
}
