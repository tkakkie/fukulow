use axum::{
    extract::{
        Path, Query, State,
        rejection::{PathRejection, QueryRejection},
    },
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use uuid::Uuid;

use crate::{
    AppState,
    auth::{ApiError, ErrorBody, SessionFirstOrganizationAuth},
    messages::no_store_json,
};

use super::{SavedMessageIds, SavedMessagePage, SavedMessagesRemoved, Target};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NoQuery {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ListQuery {
    cursor: Option<String>,
}

type TargetPath = Result<Path<(Uuid, Uuid, Uuid)>, PathRejection>;

fn target(path: TargetPath) -> Result<Target, ApiError> {
    let Path((_, channel, message)) = path.map_err(|_| ApiError::bad_request())?;
    Ok(Target { channel, message })
}

fn no_content() -> Response {
    (
        StatusCode::NO_CONTENT,
        [(header::CACHE_CONTROL, "no-store")],
    )
        .into_response()
}

#[utoipa::path(put, path = "/api/v1/orgs/{org}/channels/{id}/messages/{message_id}/saved",
    params(("org" = Uuid, Path), ("id" = Uuid, Path), ("message_id" = Uuid, Path)),
    operation_id = "save_message",
    security(("cookie" = []), ("bearer" = [])),
    responses((status = 204, description = "Saved. Repeating a save preserves saved_at."),
        (status = 400, description = "invalid input", body = ErrorBody),
        (status = 401, description = "invalid credentials", body = ErrorBody),
        (status = 404, description = "organization_unavailable or channel not found for an unavailable Channel or Message", body = ErrorBody),
        (status = 409, description = "message_deleted or saved_message_limit", body = ErrorBody),
        (status = 500, description = "internal error", body = ErrorBody),
        (status = 503, description = "lock_contention on a lock timeout (no Retry-After)", body = ErrorBody)))]
pub(crate) async fn save(
    State(state): State<AppState>,
    SessionFirstOrganizationAuth(auth): SessionFirstOrganizationAuth,
    path: TargetPath,
    query: Result<Query<NoQuery>, QueryRejection>,
) -> Result<Response, ApiError> {
    let target = target(path)?;
    query.map_err(|_| ApiError::bad_request())?;
    let auth = auth.ok_or_else(ApiError::organization_unavailable)?;
    super::save(&state.pool, auth.into(), target).await?;
    Ok(no_content())
}

#[utoipa::path(delete, path = "/api/v1/orgs/{org}/channels/{id}/messages/{message_id}/saved",
    params(("org" = Uuid, Path), ("id" = Uuid, Path), ("message_id" = Uuid, Path)),
    operation_id = "unsave_message",
    security(("cookie" = []), ("bearer" = [])),
    responses((status = 204, description = "The caller has no Saved Message at this path."),
        (status = 400, description = "invalid input", body = ErrorBody),
        (status = 401, description = "invalid credentials", body = ErrorBody),
        (status = 404, description = "organization_unavailable", body = ErrorBody),
        (status = 500, description = "internal error", body = ErrorBody)))]
pub(crate) async fn unsave(
    State(state): State<AppState>,
    SessionFirstOrganizationAuth(auth): SessionFirstOrganizationAuth,
    path: TargetPath,
    query: Result<Query<NoQuery>, QueryRejection>,
) -> Result<Response, ApiError> {
    let target = target(path)?;
    query.map_err(|_| ApiError::bad_request())?;
    let auth = auth.ok_or_else(ApiError::organization_unavailable)?;
    super::unsave(&state.pool, auth.into(), target).await?;
    Ok(no_content())
}

#[utoipa::path(get, path = "/api/v1/orgs/{org}/me/saved-messages",
    params(("org" = Uuid, Path), ("cursor" = Option<String>, Query, description = "Opaque next_cursor for this Member and Organization")),
    operation_id = "list_saved_messages",
    security(("cookie" = []), ("bearer" = [])),
    responses((status = 200, description = "Page of the caller's readable Saved Messages, newest saved first", body = SavedMessagePage),
        (status = 400, description = "invalid input, including an invalid cursor", body = ErrorBody),
        (status = 401, description = "invalid credentials", body = ErrorBody),
        (status = 404, description = "organization_unavailable", body = ErrorBody),
        (status = 500, description = "internal error", body = ErrorBody)))]
pub(crate) async fn list(
    State(state): State<AppState>,
    SessionFirstOrganizationAuth(auth): SessionFirstOrganizationAuth,
    query: Result<Query<ListQuery>, QueryRejection>,
) -> Result<Response, ApiError> {
    let auth = auth.ok_or_else(ApiError::organization_unavailable)?;
    let query = query
        .map(|Query(query)| query.cursor)
        .map_err(|_| ApiError::bad_request());
    Ok(no_store_json(
        super::list(&state.pool, auth.into(), query).await?,
    ))
}

#[utoipa::path(get, path = "/api/v1/orgs/{org}/me/saved-messages/ids",
    params(("org" = Uuid, Path)),
    operation_id = "list_saved_message_ids",
    security(("cookie" = []), ("bearer" = [])),
    responses((status = 200, description = "Readable Saved Message ids owned by the caller", body = SavedMessageIds),
        (status = 400, description = "invalid input", body = ErrorBody),
        (status = 401, description = "invalid credentials", body = ErrorBody),
        (status = 404, description = "organization_unavailable", body = ErrorBody),
        (status = 500, description = "internal error", body = ErrorBody)))]
pub(crate) async fn ids(
    State(state): State<AppState>,
    SessionFirstOrganizationAuth(auth): SessionFirstOrganizationAuth,
    query: Result<Query<NoQuery>, QueryRejection>,
) -> Result<Response, ApiError> {
    let auth = auth.ok_or_else(ApiError::organization_unavailable)?;
    let query = query.map(|_| ()).map_err(|_| ApiError::bad_request());
    Ok(no_store_json(
        super::ids(&state.pool, auth.into(), query).await?,
    ))
}

#[utoipa::path(delete, path = "/api/v1/orgs/{org}/me/saved-messages/unavailable",
    params(("org" = Uuid, Path)),
    operation_id = "clear_unavailable_saved_messages",
    security(("cookie" = []), ("bearer" = [])),
    responses((status = 200, description = "Count of the caller's unavailable Saved Messages removed", body = SavedMessagesRemoved),
        (status = 400, description = "invalid input", body = ErrorBody),
        (status = 401, description = "invalid credentials", body = ErrorBody),
        (status = 404, description = "organization_unavailable", body = ErrorBody),
        (status = 500, description = "internal error", body = ErrorBody),
        (status = 503, description = "lock_contention on a lock timeout (no Retry-After)", body = ErrorBody)))]
pub(crate) async fn clear_unavailable(
    State(state): State<AppState>,
    SessionFirstOrganizationAuth(auth): SessionFirstOrganizationAuth,
    query: Result<Query<NoQuery>, QueryRejection>,
) -> Result<Response, ApiError> {
    query.map_err(|_| ApiError::bad_request())?;
    let auth = auth.ok_or_else(ApiError::organization_unavailable)?;
    Ok(no_store_json(
        super::clear_unavailable(&state.pool, auth.into()).await?,
    ))
}
