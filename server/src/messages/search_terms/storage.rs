//! Scoped storage for the Search term maintenance pass.

use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use uuid::Uuid;

use super::Failure;

pub(super) const TERM_PAGE: usize = 512;
pub(super) const MESSAGE_PAGE: i64 = 128;
pub(super) const PROBE_BATCH: usize = 4096;

// Check the byte length before examining a potentially oversized TOAST value.
const BODY: &str = "CASE WHEN NOT deleted AND octet_length(body) <= 16000
                        THEN CASE WHEN char_length(body) <= 4000 THEN body END END";

#[derive(sqlx::FromRow)]
pub(super) struct MessageRow {
    pub(super) id: Uuid,
    pub(super) channel_id: Uuid,
    pub(super) created_at: String,
    pub(super) version: i64,
    pub(super) body: Option<String>,
    pub(super) deleted: bool,
}

impl MessageRow {
    pub(super) fn live_body(&self) -> Result<Option<&str>, Failure> {
        if self.deleted {
            return Ok(None);
        }
        self.body
            .as_deref()
            .filter(|body| !body.trim().is_empty())
            .map(Some)
            .ok_or(Failure::InvalidBody)
    }
}

#[derive(Clone, sqlx::FromRow)]
pub(super) struct TermRow {
    pub(super) channel_id: Uuid,
    pub(super) message_id: Uuid,
    pub(super) term: String,
    pub(super) created_at: String,
}

pub(super) async fn snapshot(
    pool: &PgPool,
    org: Uuid,
) -> Result<Transaction<'static, Postgres>, sqlx::Error> {
    // PostgreSQL does not rearm an active transaction deadline when its
    // value changes directly. Disarm it and arm our deadline in the same
    // round trip as BEGIN, before the backend can sit idle.
    let mut tx = pool
        .begin_with(
            "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
             SET LOCAL transaction_timeout = '0';
             SET LOCAL transaction_timeout = '12s';
             SET LOCAL idle_in_transaction_session_timeout = '10s';
             SET LOCAL statement_timeout = '5s';
             SET LOCAL lock_timeout = '1s'",
        )
        .await?;
    scope(&mut tx, org).await?;
    Ok(tx)
}

async fn scope(tx: &mut PgConnection, org: Uuid) -> Result<(), sqlx::Error> {
    crate::database::set_organization(tx, org).await?;
    sqlx::query(
        "SELECT set_config('DateStyle', 'ISO', true),
                set_config('TimeZone', 'UTC', true),
                set_config('log_parameter_max_length_on_error', '0', true),
                set_config('jit', 'off', true),
                set_config('enable_indexscan', 'on', true),
                set_config('enable_indexonlyscan', 'on', true),
                set_config('enable_seqscan', 'off', true),
                set_config('enable_bitmapscan', 'off', true),
                set_config('enable_tidscan', 'on', true)",
    )
    .execute(tx)
    .await?;
    Ok(())
}

// The lookup order mixes ASC and DESC. These disjoint ranges use real
// index bounds and together fetch at most one page, even inside a tied key.
pub(super) const WALK_FIRST: &str = "WHERE organization_id = $1";
pub(super) const WALK_TIE: &str = "WHERE organization_id = $1 AND channel_id = $3 AND term = $4
                         AND (created_at, message_id) < ($5::text::timestamptz, $6)";
pub(super) const WALK_TERM: &str = "WHERE organization_id = $1 AND channel_id = $3 AND term > $4";
pub(super) const WALK_CHANNEL: &str = "WHERE organization_id = $1 AND channel_id > $3";

pub(super) fn walk_sql(range: &str) -> String {
    format!(
        "SELECT channel_id, message_id, term, created_at::text
         FROM public.message_search_terms {range}
         ORDER BY channel_id, term, message_search_terms.created_at DESC, message_id DESC LIMIT $2"
    )
}

pub(super) async fn terms(
    tx: &mut PgConnection,
    org: Uuid,
    after: Option<&TermRow>,
) -> Result<Vec<TermRow>, sqlx::Error> {
    let Some(after) = after else {
        return sqlx::query_as(&walk_sql(WALK_FIRST))
            .bind(org)
            .bind(TERM_PAGE as i64)
            .fetch_all(tx)
            .await;
    };

    let mut rows = Vec::with_capacity(TERM_PAGE);
    for (range, bindings) in [(WALK_TIE, 3), (WALK_TERM, 2), (WALK_CHANNEL, 1)] {
        let remaining = TERM_PAGE - rows.len();
        if remaining == 0 {
            break;
        }
        let sql = walk_sql(range);
        let mut query = sqlx::query_as(&sql)
            .bind(org)
            .bind(remaining as i64)
            .bind(after.channel_id);
        if bindings >= 2 {
            query = query.bind(&after.term);
        }
        if bindings == 3 {
            query = query.bind(&after.created_at).bind(after.message_id);
        }
        rows.extend(query.fetch_all(&mut *tx).await?);
    }
    Ok(rows)
}

pub(super) fn message_ids_sql(resume: bool) -> String {
    let lower_bound = if resume { " AND id > $3" } else { "" };
    format!(
        "SELECT id FROM public.messages WHERE organization_id = $1{lower_bound} ORDER BY id LIMIT $2"
    )
}

pub(super) async fn message_ids(
    tx: &mut PgConnection,
    org: Uuid,
    after: Option<Uuid>,
) -> Result<Vec<Uuid>, sqlx::Error> {
    let sql = message_ids_sql(after.is_some());
    let mut query = sqlx::query_scalar(&sql).bind(org).bind(MESSAGE_PAGE);
    if let Some(after) = after {
        query = query.bind(after);
    }
    query.fetch_all(tx).await
}

pub(super) fn bodies_sql() -> String {
    // Keep the bounded UUID array on the outside of primary-key probes.
    format!(
        "SELECT message.* FROM unnest($2::uuid[]) AS key(id)
         CROSS JOIN LATERAL (
            SELECT id, channel_id, created_at::text, version, deleted, {BODY} AS body
            FROM public.messages WHERE organization_id = $1 AND id = key.id LIMIT 1
         ) AS message"
    )
}

pub(super) async fn bodies(
    tx: &mut PgConnection,
    org: Uuid,
    ids: &[Uuid],
) -> Result<Vec<MessageRow>, sqlx::Error> {
    sqlx::query_as(&bodies_sql())
        .bind(org)
        .bind(ids)
        .fetch_all(tx)
        .await
}

pub(super) async fn lock(
    pool: &PgPool,
    org: Uuid,
    channel: Uuid,
) -> Result<Transaction<'static, Postgres>, sqlx::Error> {
    let mut tx = pool
        .begin_with(
            "BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE;
             SET LOCAL transaction_timeout = '0';
             SET LOCAL transaction_timeout = '8s';
             SET LOCAL idle_in_transaction_session_timeout = '8s';
             SET LOCAL statement_timeout = '5s';
             SET LOCAL lock_timeout = '3s'",
        )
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
        "SELECT id, channel_id, created_at::text, version, deleted, {BODY} AS body
         FROM public.messages WHERE organization_id = $1 AND channel_id = $2 AND id = $3"
    ))
    .bind(org)
    .bind(channel)
    .bind(id)
    .fetch_one(tx)
    .await
}

const ABSENT: &str = "(SELECT 1 FROM public.message_search_terms t
                       WHERE t.organization_id = $1 AND t.channel_id = $2 AND t.message_id = $3
                         AND t.created_at = $4::text::timestamptz AND t.term = key.term) IS NULL";

pub(super) fn probe_sql(insert: bool) -> String {
    let operation = if insert {
        "INSERT INTO public.message_search_terms (organization_id, channel_id, message_id, created_at, term)
         SELECT $1, $2, $3, $4::text::timestamptz, key.term"
    } else {
        "SELECT count(*)"
    };
    format!("{operation} FROM unnest($5::text[]) AS key(term) WHERE {ABSENT}")
}

pub(super) async fn count_missing(
    tx: &mut PgConnection,
    org: Uuid,
    message: &MessageRow,
    terms: &[&str],
) -> Result<u64, sqlx::Error> {
    let count: i64 = sqlx::query_scalar(&probe_sql(false))
        .bind(org)
        .bind(message.channel_id)
        .bind(message.id)
        .bind(&message.created_at)
        .bind(terms)
        .fetch_one(tx)
        .await?;
    Ok(count as u64)
}

// Cast dates before the lookup so PostgreSQL can use created_at as an index bound.
pub(super) const COUNT_MISSING_BATCH: &str = "SELECT key.message_id, count(*)
     FROM unnest($2::uuid[], $3::uuid[], $4::text[]::timestamptz[], $5::text[])
          AS key(channel_id, message_id, created_at, term)
     WHERE (SELECT 1 FROM public.message_search_terms t
            WHERE t.organization_id = $1 AND t.channel_id = key.channel_id
              AND t.message_id = key.message_id AND t.term = key.term
              AND t.created_at = key.created_at) IS NULL
     GROUP BY key.message_id";

pub(super) async fn count_missing_batch(
    tx: &mut PgConnection,
    org: Uuid,
    keys: &[(&MessageRow, String)],
) -> Result<Vec<(Uuid, i64)>, sqlx::Error> {
    let channels: Vec<_> = keys.iter().map(|(message, _)| message.channel_id).collect();
    let ids: Vec<_> = keys.iter().map(|(message, _)| message.id).collect();
    let dates: Vec<_> = keys
        .iter()
        .map(|(message, _)| message.created_at.as_str())
        .collect();
    let terms: Vec<_> = keys.iter().map(|(_, term)| term.as_str()).collect();
    sqlx::query_as(COUNT_MISSING_BATCH)
        .bind(org)
        .bind(channels)
        .bind(ids)
        .bind(dates)
        .bind(terms)
        .fetch_all(tx)
        .await
}

pub(super) async fn insert_missing(
    tx: &mut PgConnection,
    org: Uuid,
    message: &MessageRow,
    terms: &[&str],
) -> Result<u64, sqlx::Error> {
    Ok(sqlx::query(&probe_sql(true))
        .bind(org)
        .bind(message.channel_id)
        .bind(message.id)
        .bind(&message.created_at)
        .bind(terms)
        .execute(tx)
        .await?
        .rows_affected())
}

pub(super) const OBSOLETE_TIDS: &str =
    "SELECT (SELECT t.ctid::text FROM public.message_search_terms t
             WHERE t.organization_id = $1 AND t.channel_id = $2 AND t.message_id = $3
               AND t.term = key.term AND t.created_at = key.created_at::timestamptz)
     FROM unnest($4::text[], $5::text[]) WITH ORDINALITY AS key(term, created_at, ordinal)
     ORDER BY key.ordinal";

pub(super) const REMOVE: &str = "DELETE FROM public.message_search_terms
     WHERE organization_id = $1 AND channel_id = $2 AND message_id = $3
       AND ctid = ANY($4::text[]::tid[])";

pub(super) const ENABLE_TID_DELETE: &str = "SET LOCAL enable_indexscan = off";

pub(super) async fn term_tids(
    tx: &mut PgConnection,
    org: Uuid,
    message: &MessageRow,
    rows: &[TermRow],
) -> Result<Vec<Option<String>>, sqlx::Error> {
    let terms: Vec<_> = rows.iter().map(|row| row.term.as_str()).collect();
    let dates: Vec<_> = rows.iter().map(|row| row.created_at.as_str()).collect();
    sqlx::query_scalar(OBSOLETE_TIDS)
        .bind(org)
        .bind(message.channel_id)
        .bind(message.id)
        .bind(terms)
        .bind(dates)
        .fetch_all(tx)
        .await
}

pub(super) async fn remove(
    tx: &mut PgConnection,
    org: Uuid,
    message: &MessageRow,
    rows: &[TermRow],
) -> Result<u64, sqlx::Error> {
    // These tuple IDs are used immediately under the same writer barrier.
    let tids: Vec<_> = term_tids(tx, org, message, rows)
        .await?
        .into_iter()
        .flatten()
        .collect();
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
