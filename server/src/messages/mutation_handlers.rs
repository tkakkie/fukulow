use axum::{
    extract::{Path, State, rejection::PathRejection},
    response::Response,
};
use fukulow_api::{DeleteMessageRequest, EditMessageRequest, MessageMutationResponse};
use uuid::Uuid;

use super::{MessageError, delete, edit, no_store_json, send::valid_body};
use crate::{
    AppState,
    auth::{ApiJson, ErrorBody, SessionFirstOrganizationAuth},
};

pub(crate) async fn writes_disabled() -> MessageError {
    MessageError::MessageWritesDisabled
}

/// Edit a Message.
#[utoipa::path(post, path = "/api/v1/orgs/{org}/channels/{id}/messages/{message_id}/edit",
    params(("org" = Uuid, Path), ("id" = Uuid, Path), ("message_id" = Uuid, Path)),
    request_body = EditMessageRequest, security(("cookie" = []), ("bearer" = [])),
    responses((status = 200, description = "Original Edit outcome and current Message", body = MessageMutationResponse),
        (status = 400, description = "Invalid input; body must be 1..=4000 scalars, nonblank and NUL-free", body = ErrorBody),
        (status = 401, description = "Account Session unavailable", body = ErrorBody),
        (status = 403, description = "edit_not_allowed", body = ErrorBody),
        (status = 404, description = "organization_unavailable or channel not found for an inaccessible Channel or Message", body = ErrorBody),
        (status = 409, description = "operation_conflict, channel_archived, message_deleted, version_conflict, history_generation_changed, dm_peer_deactivated, or dm_peer_access_lapsed", body = ErrorBody),
        (status = 413, description = "Edit request body exceeds the size limit", body = ErrorBody),
        (status = 415, description = "Edit requires an application/json content type", body = ErrorBody),
        (status = 429, description = "send_rate_limited", body = ErrorBody,
            headers(("Retry-After" = inline(crate::auth::RetryAfterSeconds), description = "Whole seconds until the next token; at least 1"))),
        (status = 500, description = "Database or worker failure, including unknown COMMIT outcome; retry with the same operation_id", body = ErrorBody),
        (status = 503, description = "message_writes_disabled before authentication or input processing without Retry-After. send admission unavailable or send limiter unavailable includes Retry-After",
            body = ErrorBody, headers(("Retry-After" = inline(crate::auth::RetryAfterSeconds), description = "Delay in whole seconds (1 through 5) for temporary refusals")))))]
pub async fn edit_message(
    State(state): State<AppState>,
    SessionFirstOrganizationAuth(auth): SessionFirstOrganizationAuth,
    path: Result<Path<(Uuid, Uuid, Uuid)>, PathRejection>,
    ApiJson(input): ApiJson<EditMessageRequest>,
) -> Result<Response, MessageError> {
    let Path((_, channel, message)) = path.map_err(|_| MessageError::InvalidInput)?;
    if input.expected_version < 1 || !valid_body(&input.body) {
        return Err(MessageError::InvalidInput);
    }
    let auth = auth.ok_or(MessageError::OrganizationUnavailable)?;
    let request = edit::Edit {
        organization: auth.identity.organization.organization_id,
        member: (auth.identity.member.id, auth.membership_revision),
        channel,
        message,
        input,
    };
    Ok(no_store_json(edit::execute(state, request).await?))
}

/// Delete a Message.
#[utoipa::path(post, path = "/api/v1/orgs/{org}/channels/{id}/messages/{message_id}/delete",
    params(("org" = Uuid, Path), ("id" = Uuid, Path), ("message_id" = Uuid, Path)),
    request_body = DeleteMessageRequest, security(("cookie" = []), ("bearer" = [])),
    responses((status = 200, description = "Original Delete outcome and current tombstone", body = MessageMutationResponse),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 401, description = "Account Session unavailable", body = ErrorBody),
        (status = 403, description = "delete_not_allowed", body = ErrorBody),
        (status = 404, description = "organization_unavailable or channel not found for an inaccessible Channel or Message", body = ErrorBody),
        (status = 409, description = "operation_conflict, channel_archived, message_deleted, version_conflict, or history_generation_changed", body = ErrorBody),
        (status = 413, description = "Delete request body exceeds the size limit", body = ErrorBody),
        (status = 415, description = "Delete requires an application/json content type", body = ErrorBody),
        (status = 429, description = "send_rate_limited", body = ErrorBody,
            headers(("Retry-After" = inline(crate::auth::RetryAfterSeconds), description = "Whole seconds until the next token; at least 1"))),
        (status = 500, description = "Database or worker failure, including unknown COMMIT outcome; retry with the same operation_id", body = ErrorBody),
        (status = 503, description = "message_writes_disabled before authentication or input processing without Retry-After. send admission unavailable or send limiter unavailable includes Retry-After",
            body = ErrorBody, headers(("Retry-After" = inline(crate::auth::RetryAfterSeconds), description = "Delay in whole seconds (1 through 5) for temporary refusals")))))]
pub async fn delete_message(
    State(state): State<AppState>,
    SessionFirstOrganizationAuth(auth): SessionFirstOrganizationAuth,
    path: Result<Path<(Uuid, Uuid, Uuid)>, PathRejection>,
    ApiJson(input): ApiJson<DeleteMessageRequest>,
) -> Result<Response, MessageError> {
    let Path((_, channel, message)) = path.map_err(|_| MessageError::InvalidInput)?;
    if input.expected_version < 1 {
        return Err(MessageError::InvalidInput);
    }
    let auth = auth.ok_or(MessageError::OrganizationUnavailable)?;
    let request = delete::Delete {
        organization: auth.identity.organization.organization_id,
        member: (auth.identity.member.id, auth.membership_revision),
        channel,
        message,
        input,
    };
    Ok(no_store_json(delete::execute(state, request).await?))
}
