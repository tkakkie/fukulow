use super::*;
use sqlx::PgConnection;

mod cursor;
pub(crate) mod discovery;
mod identity;
mod mutation_access;
mod open;
pub mod reclamation;
mod send_access;
#[cfg(test)]
pub(crate) mod tests;
pub(crate) use cursor::Cursor;
pub use identity::{DmDiscovery, DmKind, DmPeer};
pub(crate) use identity::{identities, select};
pub(crate) use mutation_access::lock_mutation_peers;
pub use open::OpenDmRequest;
pub(crate) use open::open;
pub(crate) use send_access::{SendError, eligible_peer, send_locks};

#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum OrdinaryChannelKind {
    Channel,
}

pub(crate) async fn is_dm(
    connection: &mut PgConnection,
    org: Uuid,
    channel: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM channels WHERE organization_id=$1 AND id=$2 AND kind='dm')",
    )
    .bind(org)
    .bind(channel)
    .fetch_one(connection)
    .await
}

pub(crate) async fn reject_membership(
    connection: &mut PgConnection,
    org: Uuid,
    channel: Uuid,
) -> Result<(), ApiError> {
    if is_dm(connection, org, channel).await? {
        Err(membership_fixed())
    } else {
        Ok(())
    }
}

pub(super) fn membership_fixed() -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, "dm_membership_fixed", None)
}
