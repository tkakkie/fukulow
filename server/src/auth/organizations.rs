use sqlx::PgConnection;
use uuid::Uuid;

use super::ApiError;

pub(crate) const GENERATION_SQL: &str =
    "SELECT history_generation FROM organizations WHERE organization_id=$1";

pub(crate) async fn generation(
    tx: &mut PgConnection,
    organization: Uuid,
) -> Result<Uuid, sqlx::Error> {
    sqlx::query_scalar(GENERATION_SQL)
        .bind(organization)
        .fetch_one(tx)
        .await
}

pub(crate) async fn lock_organization(
    tx: &mut sqlx::PgConnection,
    organization: Uuid,
) -> Result<(), ApiError> {
    sqlx::query(
        "SELECT organization_id FROM organizations WHERE organization_id=$1 FOR NO KEY UPDATE",
    )
    .bind(organization)
    .fetch_optional(tx)
    .await?
    .ok_or_else(ApiError::organization_unavailable)?;
    Ok(())
}

pub(crate) async fn share_organization(
    tx: &mut sqlx::PgConnection,
    organization: Uuid,
) -> Result<(), ApiError> {
    sqlx::query("SELECT organization_id FROM organizations WHERE organization_id=$1 FOR SHARE")
        .bind(organization)
        .fetch_optional(tx)
        .await?
        .ok_or_else(ApiError::organization_unavailable)?;
    Ok(())
}

/// Global maintenance exception: one Organization id, with wraparound, no tenant data.
pub(crate) async fn next_maintenance_organization(
    pool: &sqlx::PgPool,
    after: Option<Uuid>,
) -> Result<Option<Uuid>, sqlx::Error> {
    crate::database::read_only(pool, async |tx: &mut sqlx::PgConnection| {
        sqlx::query("SET LOCAL statement_timeout = '1s'")
            .execute(&mut *tx)
            .await?;
        sqlx::query_scalar("SELECT public.fukulow_next_maintenance_organization($1)")
            .bind(after)
            .fetch_one(tx)
            .await
    })
    .await
}

/// The restricted maintenance page returns up to 32 Organization ids in turn order.
/// With no active transaction timer, the function's 1 s timeout arms on entry
/// and terminates the backend if it fires (25P04). The caller bounds checkout
/// and work before function entry separately.
pub(crate) async fn receipt_discovery_organizations(
    pool: &sqlx::PgPool,
    after: Option<Uuid>,
) -> Result<Vec<Uuid>, sqlx::Error> {
    crate::database::detached_query(pool, async |connection: &mut sqlx::PgConnection| {
        sqlx::query_scalar("SELECT public.fukulow_receipt_discovery_organizations($1)")
            .bind(after)
            .fetch_one(connection)
            .await
    })
    .await
}
