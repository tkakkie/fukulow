use axum::{
    extract::{Path, State, rejection::PathRejection},
    response::Response,
};
use fukulow_api::ReactionCount;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use super::write::{Reaction, execute};
use crate::{
    AppState,
    auth::{ApiJson, ErrorBody, SessionFirstOrganizationAuth},
    messages::{MessageError, no_store_json},
};

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ReactionRequest {
    pub history_generation: Option<Uuid>,
    pub operation_id: Uuid,
    pub member_id: Uuid,
    pub emoji: String,
    pub present: bool,
}

#[derive(Debug, Deserialize, Serialize, ToSchema)]
pub struct ReactionResponse {
    pub history_generation: Uuid,
    pub operation_id: Uuid,
    pub message_id: Uuid,
    pub member_id: Uuid,
    pub emoji: String,
    /// Outcome of this operation, including on a retry.
    pub present: bool,
    /// Position allocated by the original operation, null for a no-op.
    #[schema(required = true, minimum = 1)]
    pub operation_event_seq: Option<i64>,
    #[schema(minimum = 0)]
    pub reactions_version: i64,
    /// Channel position observed alongside the current Reaction state.
    #[schema(minimum = 0)]
    pub observed_seq: i64,
    #[schema(max_items = 20)]
    pub reactions: Vec<ReactionCount>,
    #[schema(max_items = 20)]
    pub my_reactions: Vec<String>,
    pub deleted: bool,
}

/// Set the current Member's Reaction on a Message.
#[utoipa::path(post, path = "/api/v1/orgs/{org}/channels/{id}/messages/{message_id}/reactions",
    params(("org" = Uuid, Path), ("id" = Uuid, Path), ("message_id" = Uuid, Path)),
    request_body = ReactionRequest, security(("cookie" = []), ("bearer" = [])),
    responses((status = 200, description = "Committed Reaction, canonical retry, or no-op", body = ReactionResponse),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 401, description = "Account Session unavailable", body = ErrorBody),
        (status = 403, description = "reaction_not_own", body = ErrorBody),
        (status = 404, description = "organization_unavailable or channel not found for an inaccessible Channel or Message", body = ErrorBody),
        (status = 409, description = "operation_conflict, channel_archived, message_deleted, history_generation_changed, dm_peer_deactivated, or dm_peer_access_lapsed", body = ErrorBody),
        (status = 413, description = "Reaction request body exceeds the size limit", body = ErrorBody),
        (status = 415, description = "Reaction requires an application/json content type", body = ErrorBody),
        (status = 422, description = "emoji_unknown or reaction_limit", body = ErrorBody),
        (status = 429, description = "reaction_rate_limited", body = ErrorBody,
            headers(("Retry-After" = inline(crate::auth::RetryAfterSeconds), description = "Delay until a token is available in whole seconds (at least 1)"))),
        (status = 500, description = "Database or worker failure, including unknown COMMIT outcome; retry with the same operation_id", body = ErrorBody),
        (status = 503, description = "reaction_writes_disabled before authentication or input processing without Retry-After. Temporary writer admission or limiter saturation includes Retry-After",
            body = ErrorBody, headers(("Retry-After" = inline(crate::auth::RetryAfterSeconds), description = "Delay in whole seconds (1 through 5) for temporary refusals")))))]
pub async fn set_reaction(
    State(state): State<AppState>,
    SessionFirstOrganizationAuth(auth): SessionFirstOrganizationAuth,
    path: Result<Path<(Uuid, Uuid, Uuid)>, PathRejection>,
    ApiJson(input): ApiJson<ReactionRequest>,
) -> Result<Response, MessageError> {
    let Path((_, channel, message)) = path.map_err(|_| MessageError::InvalidInput)?;
    let auth = auth.ok_or(MessageError::OrganizationUnavailable)?;
    let reaction = Reaction {
        organization: auth.identity.organization.organization_id,
        member: (auth.identity.member.id, auth.membership_revision),
        channel,
        message,
        input,
    };
    Ok(no_store_json(execute(state, reaction).await?))
}

pub(crate) async fn writes_disabled() -> MessageError {
    MessageError::ReactionWritesDisabled
}
