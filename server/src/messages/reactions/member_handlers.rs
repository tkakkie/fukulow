use axum::{
    extract::{
        Path, Query, State,
        rejection::{PathRejection, QueryRejection},
    },
    response::Response,
};
use serde::Deserialize;
use utoipa::IntoParams;
use uuid::Uuid;

use super::members::{self, ReactorPage};
use crate::{
    AppState,
    auth::{ErrorBody, SessionFirstOrganizationAuth},
    messages::{MessageError, no_store_json},
};

pub(crate) const PATH: &str =
    "/api/v1/orgs/{org}/channels/{id}/messages/{message_id}/reactions/{emoji}/members";

#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct ReactorQuery {
    /// Exclusive continuation from the previous page.
    cursor: Option<Uuid>,
}

/// List the Members who reacted to a readable Message with the given emoji.
#[utoipa::path(get, path = PATH,
    params(("org" = Uuid, Path), ("id" = Uuid, Path), ("message_id" = Uuid, Path),
        ("emoji" = String, Path, description = "Catalog emoji"), ReactorQuery),
    security(("cookie" = []), ("bearer" = [])),
    responses((status = 200, description = "Current reactors in ascending Member ID order", body = ReactorPage),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 401, description = "Account Session unavailable", body = ErrorBody),
        (status = 404, description = "organization_unavailable or channel not found for an inaccessible Channel or Message", body = ErrorBody),
        (status = 409, description = "message_deleted", body = ErrorBody),
        (status = 422, description = "emoji_unknown", body = ErrorBody),
        (status = 500, description = "Database failure", body = ErrorBody)))]
pub async fn list_reactors(
    State(state): State<AppState>,
    SessionFirstOrganizationAuth(auth): SessionFirstOrganizationAuth,
    path: Result<Path<(Uuid, Uuid, Uuid, String)>, PathRejection>,
    query: Result<Query<ReactorQuery>, QueryRejection>,
) -> Result<Response, MessageError> {
    let Path((_, channel, message, emoji)) = path.map_err(|_| MessageError::InvalidInput)?;
    let Query(query) = query.map_err(|_| MessageError::InvalidInput)?;
    let auth = auth.ok_or(MessageError::OrganizationUnavailable)?;
    let page = members::page(&state.pool, &auth, channel, message, &emoji, query.cursor).await?;
    Ok(no_store_json(page))
}
