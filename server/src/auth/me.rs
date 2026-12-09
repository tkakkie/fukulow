use crate::AppState;
use axum::{
    Json,
    extract::State,
    http::header,
    response::{IntoResponse, Response},
};

use super::{
    AccountAuth, AccountIdentity, Action, Actor, ApiError, Auth, ErrorBody, Identity, Resource,
    authorization, identity::account_identity,
};

#[utoipa::path(get, path = "/api/v1/me", security(("cookie" = []), ("bearer" = [])),
    responses((status = 200, description = "Current Account and active Organizations", body = AccountIdentity, headers(("X-Fukulow-Session-Tag" = String))),
    (status = 401, description = "Missing, invalid, expired, or revoked Account Session credential", body = ErrorBody),
    (status = 500, description = "Database failure while resolving the session identity", body = ErrorBody)))]
pub async fn me(State(state): State<AppState>, auth: AccountAuth) -> Result<Response, ApiError> {
    authorization::require(Actor::Account, Action::Account, Resource::Global)?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(account_identity(&state.pool, auth.account_id).await?),
    )
        .into_response())
}

#[utoipa::path(get, path = "/api/v1/orgs/{org}/me", params(("org" = Uuid, Path, description = "Organization id")), security(("cookie" = []), ("bearer" = [])),
 responses((status=200, description="Active Member in this Organization",body=Identity, headers(("X-Fukulow-Session-Tag" = String))),
 (status=400,description="Malformed Organization id",body=ErrorBody),
 (status=401,description="Account Session ended",body=ErrorBody),
 (status=404,description="Non-Member, unknown Organization or deactivated Member: organization_unavailable",body=ErrorBody),
 (status=500,description="Database failure",body=ErrorBody)))]
pub async fn organization_me(auth: Auth) -> Result<Response, ApiError> {
    auth.require(Action::ReadOrganization)?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(auth.identity)).into_response())
}

#[cfg(test)]
mod tests;
