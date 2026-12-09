use crate::auth::Role;
use sqlx::PgConnection;
use uuid::Uuid;

// Match the list's expiry range for the index and use the clock to decide validity.
// Counting up to the cap is enough even for Organizations already above it.
const QUOTA_COUNT_SQL: &str = "SELECT count(*) FROM (\
    SELECT 1 FROM invites WHERE organization_id=$1 AND accepted_at IS NULL AND revoked_at IS NULL \
    AND expires_at>statement_timestamp() AND expires_at>clock_timestamp() \
    AND (role='owner')=$2 LIMIT $3\
    ) outstanding";

pub(super) async fn count_outstanding(
    tx: &mut PgConnection,
    org: Uuid,
    owner: bool,
    limit: i64,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(QUOTA_COUNT_SQL)
        .bind(org)
        .bind(owner)
        .bind(limit)
        .fetch_one(tx)
        .await
}

pub(super) async fn insert_invite(
    tx: &mut PgConnection,
    org: Uuid,
    id: Uuid,
    email: String,
    role: Role,
    token_hash: Vec<u8>,
    issuer: Uuid,
) -> Result<String, sqlx::Error> {
    sqlx::query_scalar("INSERT INTO invites (organization_id,id,email,role,token_hash,created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')")
        .bind(org).bind(id).bind(email).bind(role).bind(token_hash).bind(issuer).fetch_one(tx).await
}
