use crate::{auth::Role, database};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

pub(super) async fn find_valid_invite(
    tx: &mut PgConnection,
    org: Uuid,
    hash: &[u8],
    lock: bool,
) -> Result<Option<(String, Role, Uuid)>, sqlx::Error> {
    let sql = format!(
        "SELECT email,role,created_by FROM invites WHERE organization_id=$1 AND token_hash=$2 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp(){}",
        if lock { " FOR UPDATE" } else { "" }
    );
    sqlx::query_as(&sql)
        .bind(org)
        .bind(hash)
        .fetch_optional(tx)
        .await
}

pub(super) async fn account_exists(pool: &PgPool, email: &str) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM accounts WHERE email=$1)")
        .bind(email)
        .fetch_one(&mut *database::acquire(pool).await?)
        .await
}

pub(super) async fn active_issuer_role(
    tx: &mut PgConnection,
    org: Uuid,
    issuer: Uuid,
) -> Result<Option<Role>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT role FROM users WHERE organization_id=$1 AND id=$2 AND deactivated_at IS NULL",
    )
    .bind(org)
    .bind(issuer)
    .fetch_optional(tx)
    .await
}

pub(super) async fn account_matches(
    tx: &mut PgConnection,
    account: Uuid,
    email: &str,
    token_hash: Vec<u8>,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM accounts a JOIN account_sessions s ON s.account_id=a.id WHERE a.id=$1 AND a.email=$2 AND s.token_hash=$3 AND s.expires_at>clock_timestamp())")
        .bind(account).bind(email).bind(token_hash).fetch_one(tx).await
}

pub(super) async fn insert_account(
    tx: &mut PgConnection,
    email: String,
    password_hash: Option<String>,
) -> Result<Option<Uuid>, sqlx::Error> {
    sqlx::query_scalar("INSERT INTO accounts (id,email,password_hash) VALUES ($1,$2,$3) ON CONFLICT (email) DO NOTHING RETURNING id")
        .bind(Uuid::new_v4()).bind(email).bind(password_hash).fetch_optional(tx).await
}

pub(super) async fn existing_member(
    tx: &mut PgConnection,
    org: Uuid,
    account: Uuid,
) -> Result<Option<Uuid>, sqlx::Error> {
    sqlx::query_scalar("SELECT id FROM users WHERE organization_id=$1 AND account_id=$2")
        .bind(org)
        .bind(account)
        .fetch_optional(tx)
        .await
}

pub(super) async fn upsert_member(
    tx: &mut PgConnection,
    org: Uuid,
    account: Uuid,
    name: String,
    role: Role,
) -> Result<Option<(Uuid, String, Role)>, sqlx::Error> {
    sqlx::query_as("INSERT INTO users (organization_id,id,account_id,name,role) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (organization_id,account_id) DO UPDATE SET deactivated_at=NULL,name=EXCLUDED.name,role=EXCLUDED.role WHERE users.deactivated_at IS NOT NULL RETURNING id,name,role")
        .bind(org).bind(Uuid::new_v4()).bind(account).bind(name).bind(role).fetch_optional(tx).await
}

pub(super) async fn consume_invite(
    tx: &mut PgConnection,
    org: Uuid,
    hash: Vec<u8>,
) -> Result<u64, sqlx::Error> {
    Ok(sqlx::query("UPDATE invites SET accepted_at=clock_timestamp() WHERE organization_id=$1 AND token_hash=$2 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>clock_timestamp()")
        .bind(org).bind(hash).execute(tx).await?.rows_affected())
}

pub(super) async fn organization_name(
    tx: &mut PgConnection,
    org: Uuid,
) -> Result<String, sqlx::Error> {
    sqlx::query_scalar("SELECT name FROM organizations WHERE organization_id=$1")
        .bind(org)
        .fetch_one(tx)
        .await
}
