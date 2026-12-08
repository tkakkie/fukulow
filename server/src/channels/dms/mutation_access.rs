use sqlx::PgConnection;
use uuid::Uuid;

use super::{
    ApiError,
    send_access::{SendError, lock_members_and_grants, require_peer},
};

/// The Channel row is already locked. Keep peer eligibility separate from actor
/// authorization so canonical retries can resolve before the peer verdict.
pub(crate) async fn lock_mutation_peers(
    connection: &mut PgConnection,
    org: Uuid,
    sender: (Uuid, i64),
    channel: Uuid,
    pair: [Uuid; 2],
) -> Result<Result<(), ApiError>, SendError> {
    let (members, grants) =
        lock_members_and_grants(connection, org, sender, channel, &pair).await?;
    let peer = members
        .iter()
        .find(|peer| peer.id != sender.0 && peer.active);
    Ok(require_peer(peer, &grants))
}
