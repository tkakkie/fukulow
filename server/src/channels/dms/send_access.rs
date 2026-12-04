use super::{ApiError, auth};
use sqlx::PgConnection;
use uuid::Uuid;

#[derive(Debug)]
pub(crate) enum SendError {
    Denied(ApiError),
    Db(sqlx::Error),
}

impl From<sqlx::Error> for SendError {
    fn from(error: sqlx::Error) -> Self {
        Self::Db(error)
    }
}

impl From<ApiError> for SendError {
    fn from(error: ApiError) -> Self {
        Self::Denied(error)
    }
}

async fn pair(
    connection: &mut PgConnection,
    org: Uuid,
    channel: Uuid,
) -> Result<Option<(Uuid, Uuid)>, sqlx::Error> {
    sqlx::query_as("SELECT lower_member_id,higher_member_id FROM channels WHERE organization_id=$1 AND id=$2 AND kind='dm'")
        .bind(org).bind(channel).fetch_optional(connection).await
}

pub(crate) async fn send_locks(
    connection: &mut PgConnection,
    org: Uuid,
    sender: (Uuid, i64),
    channel: Uuid,
    targets: &[Uuid],
) -> Result<Option<(Vec<(Uuid, i64, Uuid)>, Vec<Uuid>)>, SendError> {
    let Some((a, b)) = pair(connection, org, channel).await? else {
        return Ok(None);
    };
    if ![a, b].contains(&sender.0) {
        return Err(ApiError::channel_not_found().into());
    }
    let mut ids = targets.to_vec();
    ids.extend([a, b]);
    ids.sort_unstable();
    ids.dedup();
    let (members, grants) = lock_members_and_grants(connection, org, sender, channel, &ids).await?;
    let accepted = members
        .into_iter()
        .filter(|m| {
            m.active
                && [a, b].contains(&m.id)
                && targets.contains(&m.id)
                && grants
                    .iter()
                    .any(|g| g.0 == m.id && g.1 == m.membership_revision)
        })
        .map(|m| m.id)
        .collect();
    Ok(Some((grants, accepted)))
}

type Grant = (Uuid, i64, Uuid);

async fn lock_members_and_grants(
    connection: &mut PgConnection,
    org: Uuid,
    sender: (Uuid, i64),
    channel: Uuid,
    ids: &[Uuid],
) -> Result<(Vec<auth::members::Participant>, Vec<Grant>), SendError> {
    let members = auth::members::participants(connection, org, ids, true).await?;
    let actor = members
        .iter()
        .find(|m| m.id == sender.0 && m.active && m.membership_revision == sender.1)
        .ok_or_else(ApiError::organization_unavailable)?;
    let grants: Vec<Grant> =sqlx::query_as("SELECT member_id,membership_revision,grant_id FROM channel_members WHERE organization_id=$1 AND channel_id=$2 ORDER BY member_id FOR SHARE")
        .bind(org).bind(channel).fetch_all(&mut *connection).await?;
    if !grants
        .iter()
        .any(|g| g.0 == actor.id && g.1 == actor.membership_revision)
    {
        return Err(ApiError::channel_not_found().into());
    }
    Ok((members, grants))
}

/// The Channel row is already locked. Keep peer eligibility separate from actor
/// authorization so canonical retries can resolve before the peer verdict.
pub(crate) async fn lock_reaction_peers(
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

fn require_peer(
    peer: Option<&auth::members::Participant>,
    grants: &[Grant],
) -> Result<(), ApiError> {
    let peer = peer.ok_or_else(ApiError::dm_peer_deactivated)?;
    if !grants
        .iter()
        .any(|g| g.0 == peer.id && g.1 == peer.membership_revision)
    {
        return Err(ApiError::dm_peer_access_lapsed());
    }
    Ok(())
}

// Call only after the canonical lookup, while send_locks retains both Members/grants.
pub(crate) async fn eligible_peer(
    connection: &mut PgConnection,
    org: Uuid,
    sender: Uuid,
    grants: &[(Uuid, i64, Uuid)],
) -> Result<(), SendError> {
    let ids = grants
        .iter()
        .map(|g| g.0)
        .filter(|id| *id != sender)
        .collect::<Vec<_>>();
    let peers = auth::members::participants(connection, org, &ids, false).await?;
    require_peer(peers.first().filter(|p| p.active), grants)?;
    Ok(())
}
