use uuid::Uuid;

use super::dms;
use crate::auth::{self, Action, Actor, ApiError, Resource, Role, authorize};

async fn current_role(
    connection: &mut sqlx::PgConnection,
    organization: Uuid,
    member: (Uuid, i64),
    lock: bool,
) -> Result<Option<Role>, sqlx::Error> {
    let sql = format!(
        "SELECT role FROM ({}) u",
        auth::member_queries::current_member_sql(lock)
    );
    sqlx::query_scalar(&sql)
        .bind(organization)
        .bind(member.0)
        .bind(member.1)
        .fetch_optional(connection)
        .await
}

// Only writes retain the Member lock through COMMIT, fencing concurrent deactivation.
pub(crate) async fn is_visible_for_write(
    connection: &mut sqlx::PgConnection,
    organization_id: Uuid,
    member: (Uuid, i64),
    channel_id: Uuid,
) -> Result<Option<bool>, sqlx::Error> {
    // Lock Member first, then the grant through COMMIT. DELETE/renewal cannot
    // pass an admitted send or mark-read; public non-Guests need no grant.
    let role = current_role(connection, organization_id, member, true).await?;
    let Some(role) = role else {
        return Ok(None);
    };
    let public: Option<bool> = sqlx::query_scalar(
        "SELECT COALESCE(visibility = 'public',false) FROM channels WHERE organization_id=$1 AND id=$2 AND (kind='channel' OR $3 IN(lower_member_id,higher_member_id))",
    )
    .bind(organization_id)
    .bind(channel_id)
    .bind(member.0)
    .fetch_optional(&mut *connection)
    .await?;
    let Some(public) = public else {
        return Ok(Some(false));
    };
    if authorize(
        Actor::Member {
            organization: organization_id,
            role,
            channel_member: false,
            channel_manager: false,
        },
        Action::ReadChannel,
        Resource::Channel {
            organization: organization_id,
            public,
        },
    )
    .allowed
    {
        return Ok(Some(true));
    }
    let grant: Option<Uuid> = sqlx::query_scalar("SELECT member_id FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3 AND membership_revision=$4 FOR SHARE")
        .bind(organization_id).bind(channel_id).bind(member.0).bind(member.1).fetch_optional(connection).await?;
    Ok(Some(
        authorize(
            Actor::Member {
                organization: organization_id,
                role,
                channel_member: grant.is_some(),
                channel_manager: false,
            },
            Action::ReadChannel,
            Resource::Channel {
                organization: organization_id,
                public,
            },
        )
        .allowed,
    ))
}

pub(crate) enum ChannelLock {
    Share,
    NoKeyUpdate,
}

pub(crate) enum LockedAccess {
    OrganizationUnavailable,
    ChannelUnavailable,
    Visible {
        actor: Actor,
        resource: Resource,
        archived: bool,
    },
}

/// Channel -> Member -> grant, after any required Organization lock.
pub(crate) async fn lock_channel_access(
    tx: &mut sqlx::PgConnection,
    organization: Uuid,
    member: (Uuid, i64),
    channel: Uuid,
    lock: ChannelLock,
) -> Result<LockedAccess, sqlx::Error> {
    let row = channel_row(tx, organization, member.0, channel, Some(lock)).await?;
    member_access(tx, organization, member, channel, row, true).await
}

/// Call in a read-only snapshot to check the same authority without row locks.
pub(crate) async fn channel_access_in_snapshot(
    tx: &mut sqlx::PgConnection,
    organization: Uuid,
    member: (Uuid, i64),
    channel: Uuid,
) -> Result<LockedAccess, sqlx::Error> {
    let row = channel_row(tx, organization, member.0, channel, None).await?;
    member_access(tx, organization, member, channel, row, false).await
}

pub(crate) async fn lock_message_access_with_peer_check(
    tx: &mut sqlx::PgConnection,
    organization: Uuid,
    member: (Uuid, i64),
    channel: Uuid,
    require_dm_peer: bool,
) -> Result<(bool, Result<(), ApiError>), dms::SendError> {
    let row = channel_row(
        tx,
        organization,
        member.0,
        channel,
        Some(ChannelLock::Share),
    )
    .await?;
    if require_dm_peer && let Some((None, archived, Some(a), Some(b))) = row {
        let peer = dms::lock_mutation_peers(tx, organization, member, channel, [a, b]).await?;
        return Ok((archived, peer));
    }
    match member_access(tx, organization, member, channel, row, true).await? {
        LockedAccess::OrganizationUnavailable => Err(ApiError::organization_unavailable().into()),
        LockedAccess::ChannelUnavailable => Err(ApiError::channel_not_found().into()),
        LockedAccess::Visible { archived, .. } => Ok((archived, Ok(()))),
    }
}

type ChannelRow = (Option<bool>, bool, Option<Uuid>, Option<Uuid>);

async fn channel_row(
    tx: &mut sqlx::PgConnection,
    organization: Uuid,
    member: Uuid,
    channel: Uuid,
    lock: Option<ChannelLock>,
) -> Result<Option<ChannelRow>, sqlx::Error> {
    let locking = match lock {
        Some(ChannelLock::Share) => "FOR SHARE",
        Some(ChannelLock::NoKeyUpdate) => "FOR NO KEY UPDATE",
        None => "",
    };
    let sql = format!(
        "SELECT visibility='public', archived_at IS NOT NULL, lower_member_id, higher_member_id \
         FROM channels WHERE organization_id=$1 AND id=$2 \
         AND (kind='channel' OR $3 IN(lower_member_id,higher_member_id)) {locking}"
    );
    sqlx::query_as(&sql)
        .bind(organization)
        .bind(channel)
        .bind(member)
        .fetch_optional(tx)
        .await
}

async fn member_access(
    tx: &mut sqlx::PgConnection,
    organization: Uuid,
    member: (Uuid, i64),
    channel: Uuid,
    channel_state: Option<ChannelRow>,
    lock: bool,
) -> Result<LockedAccess, sqlx::Error> {
    let role = current_role(tx, organization, member, lock).await?;
    let Some(role) = role else {
        return Ok(LockedAccess::OrganizationUnavailable);
    };
    let Some((public, archived, ..)) = channel_state else {
        return Ok(LockedAccess::ChannelUnavailable);
    };
    let resource = match public {
        Some(public) => Resource::Channel {
            organization,
            public,
        },
        None => Resource::Dm { organization },
    };
    let manager = if public == Some(true) && role != Role::Guest {
        None
    } else {
        let locking = if lock { " FOR SHARE" } else { "" };
        sqlx::query_scalar::<_, bool>(&format!(
            "SELECT manager FROM channel_members WHERE organization_id=$1 AND channel_id=$2 \
             AND member_id=$3 AND membership_revision=$4{locking}"
        ))
        .bind(organization)
        .bind(channel)
        .bind(member.0)
        .bind(member.1)
        .fetch_optional(tx)
        .await?
    };
    let actor = Actor::Member {
        organization,
        role,
        channel_member: manager.is_some(),
        channel_manager: manager.unwrap_or(false),
    };
    Ok(if authorize(actor, Action::ReadChannel, resource).allowed {
        LockedAccess::Visible {
            actor,
            resource,
            archived,
        }
    } else {
        LockedAccess::ChannelUnavailable
    })
}

pub(crate) struct SendTargetAccess {
    pub(crate) sender_visible: Option<bool>,
    pub(crate) archived: bool,
    pub(crate) accepted_targets: Vec<Uuid>,
}

// All Member locks precede every grant lock. The Channel lock holds visibility
// stable and is taken before Members, matching access-changing transactions.
pub(crate) async fn authorize_send_targets(
    connection: &mut sqlx::PgConnection,
    organization: Uuid,
    sender: (Uuid, i64),
    channel: Uuid,
    targets: &[Uuid],
) -> Result<SendTargetAccess, sqlx::Error> {
    let channel_state: Option<(bool, bool)> = sqlx::query_as(
        "SELECT visibility='public', archived_at IS NOT NULL FROM channels WHERE organization_id=$1 AND id=$2 AND kind='channel' FOR SHARE",
    )
    .bind(organization)
    .bind(channel)
    .fetch_optional(&mut *connection)
    .await?;
    let mut ids = targets.to_vec();
    ids.push(sender.0);
    ids.sort_unstable();
    ids.dedup();
    let members = auth::member_queries::lock_send_members(connection, organization, &ids).await?;
    if !members
        .iter()
        .any(|&(id, revision, _)| (id, revision) == sender)
    {
        return Ok(SendTargetAccess {
            sender_visible: None,
            archived: false,
            accepted_targets: Vec::new(),
        });
    }
    let Some((public, archived, ..)) = channel_state else {
        return Ok(SendTargetAccess {
            sender_visible: Some(false),
            archived: false,
            accepted_targets: Vec::new(),
        });
    };
    let grants: Vec<(Uuid, i64)> = sqlx::query_as(
        "SELECT member_id,membership_revision FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=ANY($3) ORDER BY member_id FOR SHARE",
    ).bind(organization).bind(channel).bind(&ids).fetch_all(connection).await?;
    let mut accepted_targets = Vec::new();
    let mut sender_visible = false;
    for (id, revision, role) in members {
        let visible = authorize(
            Actor::Member {
                organization,
                role,
                channel_member: grants.contains(&(id, revision)),
                channel_manager: false,
            },
            Action::ReadChannel,
            Resource::Channel {
                organization,
                public,
            },
        )
        .allowed;
        if id == sender.0 {
            sender_visible = visible;
        }
        if visible && targets.contains(&id) {
            accepted_targets.push(id);
        }
    }
    Ok(SendTargetAccess {
        sender_visible: Some(sender_visible),
        archived,
        accepted_targets,
    })
}

mod send_set;
