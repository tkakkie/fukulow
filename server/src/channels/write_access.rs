use uuid::Uuid;

use crate::auth::{self, Action, Actor, Resource, Role, authorize};

// Only writes retain the Member lock through COMMIT, fencing concurrent deactivation.
pub(crate) async fn is_visible_for_write(
    connection: &mut sqlx::PgConnection,
    organization_id: Uuid,
    member: (Uuid, i64),
    channel_id: Uuid,
) -> Result<Option<bool>, sqlx::Error> {
    // Lock Member first, then the grant through COMMIT. DELETE/renewal cannot
    // pass an admitted send or mark-read; public non-Guests need no grant.
    let sql = format!("SELECT role FROM ({}) u", auth::current_member_sql(true));
    let role: Option<Role> = sqlx::query_scalar(&sql)
        .bind(organization_id)
        .bind(member.0)
        .bind(member.1)
        .fetch_optional(&mut *connection)
        .await?;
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
    let locking = match lock {
        ChannelLock::Share => "FOR SHARE",
        ChannelLock::NoKeyUpdate => "FOR NO KEY UPDATE",
    };
    let sql = format!(
        "SELECT visibility='public', archived_at IS NOT NULL FROM channels WHERE organization_id=$1 AND id=$2 \
         AND (kind='channel' OR $3 IN(lower_member_id,higher_member_id)) {locking}"
    );
    let channel_state = sqlx::query_as::<_, (Option<bool>, bool)>(&sql)
        .bind(organization)
        .bind(channel)
        .bind(member.0)
        .fetch_optional(&mut *tx)
        .await?;
    let sql = format!("SELECT role FROM ({}) u", auth::current_member_sql(true));
    let role: Option<Role> = sqlx::query_scalar(&sql)
        .bind(organization)
        .bind(member.0)
        .bind(member.1)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(role) = role else {
        return Ok(LockedAccess::OrganizationUnavailable);
    };
    let Some((public, archived)) = channel_state else {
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
        sqlx::query_scalar::<_, bool>(
            "SELECT manager FROM channel_members WHERE organization_id=$1 AND channel_id=$2 \
             AND member_id=$3 AND membership_revision=$4 FOR SHARE",
        )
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

// All Member locks precede every grant lock. The Channel lock holds visibility
// stable and is taken before Members, matching access-changing transactions.
pub(crate) async fn authorize_send_targets(
    connection: &mut sqlx::PgConnection,
    organization: Uuid,
    sender: (Uuid, i64),
    channel: Uuid,
    targets: &[Uuid],
) -> Result<(Option<bool>, bool, Vec<Uuid>), sqlx::Error> {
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
    let members = auth::members::lock_send_members(connection, organization, &ids).await?;
    if !members
        .iter()
        .any(|&(id, revision, _)| (id, revision) == sender)
    {
        return Ok((None, false, Vec::new()));
    }
    let Some((public, archived)) = channel_state else {
        return Ok((Some(false), false, Vec::new()));
    };
    let grants: Vec<(Uuid, i64)> = sqlx::query_as(
        "SELECT member_id,membership_revision FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=ANY($3) ORDER BY member_id FOR SHARE",
    ).bind(organization).bind(channel).bind(&ids).fetch_all(connection).await?;
    let mut accepted = Vec::new();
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
            accepted.push(id);
        }
    }
    Ok((Some(sender_visible), archived, accepted))
}
