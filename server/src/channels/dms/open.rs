use super::{Action, Actor, ApiError, Auth, Resource, StatusCode, activity, auth, discovery};
use serde::Deserialize;
use sqlx::PgConnection;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct OpenDmRequest {
    pub member_id: Uuid,
    #[serde(default)]
    pub renew: bool,
}

pub(crate) async fn open(
    connection: &mut PgConnection,
    auth: &Auth,
    input: &OpenDmRequest,
    activity: &activity::Activity,
) -> Result<(Uuid, bool, Option<activity::DmPublication>), ApiError> {
    let org = auth.identity.organization.organization_id;
    let caller = auth.identity.member.id;
    auth::organizations::lock_organization(connection, org).await?;
    let caller_rows = auth::member_queries::participants(connection, org, &[caller], false).await?;
    let fresh = caller_rows
        .first()
        .filter(|m| m.active && m.membership_revision == auth.membership_revision)
        .ok_or_else(ApiError::organization_unavailable)?;
    auth::authorization::require(
        Actor::Member {
            organization: org,
            role: fresh.role,
            channel_member: false,
            channel_manager: false,
        },
        Action::OpenDm,
        Resource::Organization(org),
    )?;
    if caller == input.member_id {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "dm_self_not_allowed",
            None,
        ));
    }
    let mut ids = [caller, input.member_id];
    ids.sort();
    let existing: Option<Uuid> = sqlx::query_scalar("SELECT id FROM channels WHERE organization_id=$1 AND lower_member_id=$2 AND higher_member_id=$3 AND kind='dm' FOR NO KEY UPDATE")
        .bind(org).bind(ids[0]).bind(ids[1]).fetch_optional(&mut *connection).await?;
    let members = auth::member_queries::participants(connection, org, &ids, true).await?;
    let actor = members
        .iter()
        .find(|m| m.id == caller && m.active && m.membership_revision == auth.membership_revision)
        .ok_or_else(ApiError::organization_unavailable)?;
    auth::authorization::require(
        Actor::Member {
            organization: org,
            role: actor.role,
            channel_member: false,
            channel_manager: false,
        },
        Action::OpenDm,
        Resource::Organization(org),
    )?;
    let grants: Vec<(Uuid, i64, Uuid)> = if let Some(channel) = existing {
        sqlx::query_as("SELECT member_id,membership_revision,grant_id FROM channel_members WHERE organization_id=$1 AND channel_id=$2 ORDER BY member_id FOR UPDATE")
            .bind(org).bind(channel).fetch_all(&mut *connection).await?
    } else {
        Vec::new()
    };
    if !input.renew
        && let Some(channel) = existing
        && grants
            .iter()
            .any(|g| g.0 == caller && g.1 == auth.membership_revision)
    {
        return Ok((channel, false, None));
    }
    members
        .iter()
        .find(|m| m.id == input.member_id && m.active)
        .ok_or(ApiError(StatusCode::NOT_FOUND, "member_not_found", None))?;
    let channel = existing.unwrap_or_else(Uuid::new_v4);
    let lifetimes: Vec<_> = members
        .iter()
        .map(|m| {
            let current = grants
                .iter()
                .find(|g| g.0 == m.id && g.1 == m.membership_revision);
            (
                m.id,
                m.membership_revision,
                current.map(|g| g.2).unwrap_or_else(Uuid::new_v4),
                current.is_none(),
            )
        })
        .collect();
    if !lifetimes.iter().any(|g| g.3) {
        return Ok((channel, false, None));
    }
    if existing.is_none() {
        sqlx::query("INSERT INTO channels(organization_id,id,kind,lower_member_id,higher_member_id) VALUES($1,$2,'dm',$3,$4)")
            .bind(org).bind(channel).bind(ids[0]).bind(ids[1]).execute(&mut *connection).await?;
    }
    // Deferred grant FKs permit discovery writes before grant baseline triggers.
    discovery::bump(
        connection,
        org,
        channel,
        &lifetimes
            .iter()
            .map(|g| (g.0, g.1, g.2))
            .collect::<Vec<_>>(),
    )
    .await?;
    let notice = activity.arm_dm(org, lifetimes.iter().map(|g| (channel, g.0, g.3)).collect());
    for (member, revision, grant, changed) in lifetimes {
        if changed {
            sqlx::query("INSERT INTO channel_members(organization_id,channel_id,member_id,membership_revision,grant_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT(organization_id,channel_id,member_id) DO UPDATE SET membership_revision=EXCLUDED.membership_revision,grant_id=EXCLUDED.grant_id,manager=false")
                .bind(org).bind(channel).bind(member).bind(revision).bind(grant).execute(&mut *connection).await?;
        }
    }
    Ok((channel, existing.is_none(), Some(notice)))
}
