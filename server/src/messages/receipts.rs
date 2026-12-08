//! Edit/Move/Delete/Reaction operation receipts (#515 slice 2). The mutation endpoints
//! (#287, #141) resolve a receipt after reauthorization and before checking
//! `expected_version`, and record it in the mutation's transaction.
//! Resolution ignores expired receipts even before the bounded purge reaches them.
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

mod purge;
pub use purge::purge_periodically;
#[cfg(test)]
pub(super) use purge::{Purge, ReclaimOutcome};

type Digest = sha2::digest::Output<sha2::Sha256>;

/// Lifetime approved on #515. A receipt older than this is ignored and may be
/// replaced. The retry is then evaluated as a new request.
pub(super) const LIFETIME: &str = "7 days";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    #[cfg(test)]
    Edit,
    Move,
    Reaction,
    Delete,
}

impl Kind {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            #[cfg(test)]
            Self::Edit => "edit",
            Self::Move => "move",
            Self::Reaction => "reaction",
            Self::Delete => "delete",
        }
    }
}

/// One client operation. The key is `(organization, actor, operation_id)`; the
/// kind, Channel, target and intent digest must all match on a retry.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Operation {
    pub(crate) actor: Uuid,
    pub(crate) operation_id: Uuid,
    pub(crate) kind: Kind,
    pub(crate) channel: Uuid,
    pub(crate) target: Uuid,
    /// SHA-256 of the operation's canonical intent.
    pub(crate) intent: Digest,
}

/// What the committed operation produced: the version it wrote, and whether
/// the target is now deleted.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Outcome {
    pub(crate) version: i64,
    pub(crate) deleted: bool,
    pub(crate) event_seq: Option<i64>,
    pub(crate) present: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Resolution {
    /// No receipt within the lifetime: evaluate as a new request.
    New,
    /// Same key and same intent: answer this outcome, allocate nothing.
    Committed(Outcome),
    /// Same key with a different kind, Channel, target or intent: 409.
    Conflict,
}

pub(super) const RESOLVE_SQL: &str = "SELECT kind = $5 AND channel_id = $6 AND target_id = $7 AND intent_digest = $8 AS same, \
     outcome_version, outcome_deleted, outcome_event_seq, outcome_present FROM operation_receipts \
     WHERE organization_id = $1 AND actor = $2 AND operation_id = $3 AND created_at > now() - $4::interval";

/// Reads the receipt for this key in the caller's transaction.
pub(crate) async fn resolve(
    tx: &mut PgConnection,
    organization: Uuid,
    operation: &Operation,
) -> Result<Resolution, sqlx::Error> {
    let row = sqlx::query(RESOLVE_SQL)
        .bind(organization)
        .bind(operation.actor)
        .bind(operation.operation_id)
        .bind(LIFETIME)
        .bind(operation.kind.as_str())
        .bind(operation.channel)
        .bind(operation.target)
        .bind(operation.intent.as_slice())
        .fetch_optional(tx)
        .await?;
    let Some(row) = row else {
        return Ok(Resolution::New);
    };
    read_resolution(&row)
}

pub(super) fn read_resolution(row: &sqlx::postgres::PgRow) -> Result<Resolution, sqlx::Error> {
    match row.try_get::<Option<bool>, _>("same")? {
        None => return Ok(Resolution::New),
        Some(false) => return Ok(Resolution::Conflict),
        Some(true) => {}
    }
    Ok(Resolution::Committed(Outcome {
        version: row.try_get("outcome_version")?,
        deleted: row.try_get("outcome_deleted")?,
        event_seq: row.try_get("outcome_event_seq")?,
        present: row.try_get("outcome_present")?,
    }))
}

/// Records the receipt in the mutation's transaction. An expired receipt under
/// the same key is replaced. Returns false when a receipt within the lifetime
/// already holds the key: a concurrent request committed first, so the caller
/// rolls back and resolves again.
/// Requires READ COMMITTED, where the conflict re-check sees the committed
/// winner; under REPEATABLE READ or SERIALIZABLE the same race fails with 40001.
pub(crate) async fn record(
    tx: &mut PgConnection,
    organization: Uuid,
    operation: &Operation,
    outcome: Outcome,
) -> Result<bool, sqlx::Error> {
    let recorded = sqlx::query(
        "INSERT INTO operation_receipts AS r (organization_id, actor, operation_id, \
         kind, channel_id, target_id, intent_digest, outcome_version, outcome_deleted, outcome_event_seq, outcome_present) \
         VALUES ($1, $2, $3, $5, $6, $7, $8, $9, $10, $11, $12) \
         ON CONFLICT (organization_id, actor, operation_id) DO UPDATE \
         SET kind = EXCLUDED.kind, channel_id = EXCLUDED.channel_id, target_id = EXCLUDED.target_id, \
         intent_digest = EXCLUDED.intent_digest, outcome_version = EXCLUDED.outcome_version, \
         outcome_deleted = EXCLUDED.outcome_deleted, outcome_event_seq = EXCLUDED.outcome_event_seq, \
         outcome_present = EXCLUDED.outcome_present, created_at = now() \
         WHERE r.created_at <= now() - $4::interval",
    )
    .bind(organization)
    .bind(operation.actor)
    .bind(operation.operation_id)
    .bind(LIFETIME)
    .bind(operation.kind.as_str())
    .bind(operation.channel)
    .bind(operation.target)
    .bind(operation.intent.as_slice())
    .bind(outcome.version)
    .bind(outcome.deleted)
    .bind(outcome.event_seq)
    .bind(outcome.present)
    .execute(tx)
    .await?
    .rows_affected();
    Ok(recorded == 1)
}

pub(super) const BATCH_ROWS: u64 = 1_000;
pub(super) const PURGE_TX_TIMEOUT_MS: u32 = 100;

// As in organization_statement_sql, the LATERAL read depends on the materialized context.
pub(super) const HAS_EXPIRED_SQL: &str = "WITH fukulow_context AS MATERIALIZED (
    SELECT set_config('fukulow.organization_id', $1::uuid::text, true) AS id,
           set_config('transaction_timeout', $3, true) AS timeout
)
SELECT data.expired FROM fukulow_context CROSS JOIN LATERAL (
    SELECT COALESCE((
        SELECT created_at FROM operation_receipts
        WHERE organization_id=$1
        ORDER BY created_at LIMIT 1
    ) <= now() - $2::interval, false) AS expired
    WHERE fukulow_context.id IS NOT NULL OFFSET 0
) data";

#[cfg(test)]
pub(super) async fn has_expired(pool: &PgPool, organization: Uuid) -> Result<bool, sqlx::Error> {
    has_expired_with_timeout(pool, organization, PURGE_TX_TIMEOUT_MS).await
}

pub(super) async fn has_expired_with_timeout(
    pool: &PgPool,
    organization: Uuid,
    transaction_timeout_ms: u32,
) -> Result<bool, sqlx::Error> {
    crate::database::detached_query(pool, async |connection: &mut PgConnection| {
        sqlx::query_scalar(HAS_EXPIRED_SQL)
            .bind(organization)
            .bind(LIFETIME)
            .bind(transaction_timeout_ms.to_string())
            .fetch_one(connection)
            .await
    })
    .await
}

pub(super) fn purge_sql() -> String {
    // The row locks keep the selected tuple IDs stable through the DELETE.
    // Gate the target scan when the planner favors the Organization index for an empty batch.
    format!(
        "WITH expired AS MATERIALIZED (\
            SELECT ctid FROM operation_receipts \
            WHERE organization_id=$1 AND created_at <= now() - $2::interval \
            ORDER BY created_at, actor, operation_id LIMIT {BATCH_ROWS} FOR UPDATE SKIP LOCKED) \
         DELETE FROM operation_receipts r \
         WHERE r.organization_id=$1 AND r.ctid = ANY(ARRAY(SELECT ctid FROM expired)) \
           AND EXISTS (SELECT 1 FROM expired)",
    )
}

#[cfg(test)]
pub(super) async fn purge(pool: &PgPool, organization: Uuid) -> Result<u64, sqlx::Error> {
    purge_with_timeout(pool, organization, PURGE_TX_TIMEOUT_MS).await
}

pub(super) async fn purge_with_timeout(
    pool: &PgPool,
    organization: Uuid,
    transaction_timeout_ms: u32,
) -> Result<u64, sqlx::Error> {
    crate::database::organization_detached(pool, organization, async |tx: &mut PgConnection| {
        sqlx::query(&format!(
            "SET LOCAL transaction_timeout = {transaction_timeout_ms}"
        ))
        .execute(&mut *tx)
        .await?;
        let deleted = sqlx::query(&purge_sql())
            .bind(organization)
            .bind(LIFETIME)
            .execute(tx)
            .await?;
        Ok(deleted.rows_affected())
    })
    .await
}
