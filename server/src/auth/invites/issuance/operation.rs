use super::super::super::{
    Action, ApiError, Auth, Role,
    entropy::{fill_random, generate_token, hash_token},
    input::email,
    member_access, organizations,
};
use super::queries;
use crate::{AppState, database};
use axum::http::StatusCode;
use sqlx::PgConnection;
use uuid::Uuid;

const NON_OWNER_INVITE_LIMIT: i64 = 100;
const OWNER_INVITE_LIMIT: i64 = 10;

pub(super) async fn issue(
    state: &AppState,
    auth: &Auth,
    supplied_email: &str,
    role: Role,
) -> Result<(Uuid, Uuid, String, String), ApiError> {
    let email = email(supplied_email)?;
    let org = auth.identity.organization.organization_id;
    database::organization(&state.pool, org, async |tx: &mut PgConnection| {
        organizations::lock_organization(&mut *tx, org).await?;
        member_access::current_actor(&mut *tx, auth, Action::Invite(role)).await?;
        check_invite_quota(tx, org, role).await?;
        let token = generate_token(fill_random)?;
        let id = Uuid::new_v4();
        let expires_at = queries::insert_invite(
            tx,
            org,
            id,
            email,
            role,
            hash_token(&token),
            auth.identity.member.id,
        )
        .await?;
        Ok((id, org, token, expires_at))
    })
    .await
}

async fn check_invite_quota(tx: &mut PgConnection, org: Uuid, role: Role) -> Result<(), ApiError> {
    let owner = role == Role::Owner;
    let limit = if owner {
        OWNER_INVITE_LIMIT
    } else {
        NON_OWNER_INVITE_LIMIT
    };
    if queries::count_outstanding(tx, org, owner, limit).await? >= limit {
        return Err(ApiError(StatusCode::CONFLICT, "invite_limit_reached", None));
    }
    Ok(())
}
