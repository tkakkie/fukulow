use axum::{
    Json,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};

use super::{limiter, no_store_json};
use crate::auth::{ApiError, ApiErrorDetail, ErrorBody};
use crate::database::InternalError;

#[derive(Debug)]
pub enum MessageError {
    InvalidInput,
    DmTopicsNotAllowed,
    DmPeerDeactivated,
    DmPeerAccessLapsed,
    NotFound,
    TopicNotFound,
    ReplyTopicNotAllowed,
    ReplyParentNotFound,
    ReplyChainNotFound,
    OrganizationUnavailable,
    HistoryGenerationChanged,
    SnapshotExpired,
    MoveNotAllowed,
    DeleteNotAllowed,
    EditNotAllowed,
    ChannelArchived,
    MessageDeleted,
    EmojiUnknown,
    ReactionNotOwn,
    ReactionLimit,
    ReactionThrottled(u64),
    ReactionLimiterUnavailable,
    ReactionWritesDisabled,
    MessageWritesDisabled,
    VersionConflict,
    OperationConflict,
    ChainTooLarge,
    Conflict,
    AdmissionRejected,
    SendAdmissionUnavailable,
    PreparationFailed,
    ProjectionAdmissionRejected,
    /// Over the per-Member send limit: seconds until the next token.
    Throttled(u64),
    /// A send-limiter tracking cap was reached.
    LimiterSaturated,
    Internal(InternalError),
    DmDatabase(sqlx::Error),
    SendOutcomeUnknown,
    ReplayedFailure,
}

impl MessageError {
    pub(super) fn send_outcome_unknown(&self) -> bool {
        // DM authorization previously erased SQLSTATE before settlement. Keep its
        // retry decision even now that the original cause is retained.
        match self {
            Self::Internal(error) => !super::commit::definitely_rolled_back(error),
            Self::DmDatabase(_) | Self::SendOutcomeUnknown => true,
            _ => false,
        }
    }

    /// The same response for an identical request that waited on this one. Database
    /// details are not shared; the response is the same 500.
    pub(super) fn replay(&self) -> Self {
        match self {
            Self::InvalidInput => Self::InvalidInput,
            Self::DmTopicsNotAllowed => Self::DmTopicsNotAllowed,
            Self::DmPeerDeactivated => Self::DmPeerDeactivated,
            Self::DmPeerAccessLapsed => Self::DmPeerAccessLapsed,
            Self::NotFound => Self::NotFound,
            Self::TopicNotFound => Self::TopicNotFound,
            Self::ReplyTopicNotAllowed => Self::ReplyTopicNotAllowed,
            Self::ReplyParentNotFound => Self::ReplyParentNotFound,
            Self::ReplyChainNotFound => Self::ReplyChainNotFound,
            Self::OrganizationUnavailable => Self::OrganizationUnavailable,
            Self::HistoryGenerationChanged => Self::HistoryGenerationChanged,
            Self::SnapshotExpired => Self::SnapshotExpired,
            Self::MoveNotAllowed => Self::MoveNotAllowed,
            Self::DeleteNotAllowed => Self::DeleteNotAllowed,
            Self::EditNotAllowed => Self::EditNotAllowed,
            Self::ChannelArchived => Self::ChannelArchived,
            Self::MessageDeleted => Self::MessageDeleted,
            Self::EmojiUnknown => Self::EmojiUnknown,
            Self::ReactionNotOwn => Self::ReactionNotOwn,
            Self::ReactionLimit => Self::ReactionLimit,
            Self::ReactionThrottled(seconds) => Self::ReactionThrottled(*seconds),
            Self::ReactionLimiterUnavailable => Self::ReactionLimiterUnavailable,
            Self::ReactionWritesDisabled => Self::ReactionWritesDisabled,
            Self::MessageWritesDisabled => Self::MessageWritesDisabled,
            Self::VersionConflict => Self::VersionConflict,
            Self::OperationConflict => Self::OperationConflict,
            Self::ChainTooLarge => Self::ChainTooLarge,
            Self::Conflict => Self::Conflict,
            Self::AdmissionRejected => Self::AdmissionRejected,
            Self::ProjectionAdmissionRejected => Self::ProjectionAdmissionRejected,
            Self::Throttled(seconds) => Self::Throttled(*seconds),
            Self::LimiterSaturated => Self::LimiterSaturated,
            Self::SendAdmissionUnavailable
            | Self::Internal(_)
            | Self::DmDatabase(_)
            | Self::SendOutcomeUnknown
            | Self::PreparationFailed
            | Self::ReplayedFailure => Self::ReplayedFailure,
        }
    }
}

impl From<limiter::Refusal> for MessageError {
    fn from(refusal: limiter::Refusal) -> Self {
        match refusal {
            limiter::Refusal::Throttled(seconds) => Self::Throttled(seconds),
            limiter::Refusal::Saturated => Self::LimiterSaturated,
        }
    }
}

impl From<sqlx::Error> for MessageError {
    fn from(error: sqlx::Error) -> Self {
        Self::Internal(error.into())
    }
}

impl From<InternalError> for MessageError {
    fn from(error: InternalError) -> Self {
        Self::Internal(error)
    }
}

impl From<tokio::task::JoinError> for MessageError {
    fn from(error: tokio::task::JoinError) -> Self {
        InternalError::from(error).into()
    }
}

impl IntoResponse for MessageError {
    fn into_response(self) -> Response {
        let (status, error) = match self {
            Self::HistoryGenerationChanged => (StatusCode::CONFLICT, "history_generation_changed"),
            Self::SnapshotExpired => (StatusCode::CONFLICT, "snapshot_expired"),
            Self::MoveNotAllowed => (StatusCode::FORBIDDEN, "move_not_allowed"),
            Self::DeleteNotAllowed => (StatusCode::FORBIDDEN, "delete_not_allowed"),
            Self::EditNotAllowed => (StatusCode::FORBIDDEN, "edit_not_allowed"),
            Self::VersionConflict => (StatusCode::CONFLICT, "version_conflict"),
            Self::ChannelArchived => (StatusCode::CONFLICT, "channel_archived"),
            Self::MessageDeleted => (StatusCode::CONFLICT, "message_deleted"),
            Self::EmojiUnknown => (StatusCode::UNPROCESSABLE_ENTITY, "emoji_unknown"),
            Self::ReactionNotOwn => (StatusCode::FORBIDDEN, "reaction_not_own"),
            Self::ReactionLimit => (StatusCode::UNPROCESSABLE_ENTITY, "reaction_limit"),
            Self::ReactionThrottled(seconds) => {
                return retry_later(
                    StatusCode::TOO_MANY_REQUESTS,
                    seconds,
                    "reaction_rate_limited",
                );
            }
            Self::ReactionLimiterUnavailable => {
                return retry_later(
                    StatusCode::SERVICE_UNAVAILABLE,
                    1,
                    "reaction limiter unavailable",
                );
            }
            Self::ReactionWritesDisabled => {
                (StatusCode::SERVICE_UNAVAILABLE, "reaction_writes_disabled")
            }
            Self::MessageWritesDisabled => {
                (StatusCode::SERVICE_UNAVAILABLE, "message_writes_disabled")
            }
            Self::OperationConflict => (StatusCode::CONFLICT, "operation_conflict"),
            Self::ChainTooLarge => (StatusCode::CONFLICT, "chain_too_large"),
            Self::InvalidInput => (StatusCode::BAD_REQUEST, "invalid input"),
            Self::DmTopicsNotAllowed => (StatusCode::BAD_REQUEST, "dm_topics_not_allowed"),
            Self::DmPeerDeactivated => return ApiError::dm_peer_deactivated().into_response(),
            Self::DmPeerAccessLapsed => return ApiError::dm_peer_access_lapsed().into_response(),
            Self::ReplyTopicNotAllowed => (StatusCode::BAD_REQUEST, "reply_topic_not_allowed"),
            Self::ReplyParentNotFound => (StatusCode::NOT_FOUND, "reply_parent_not_found"),
            Self::ReplyChainNotFound => (StatusCode::NOT_FOUND, "reply_chain_not_found"),
            Self::TopicNotFound => (StatusCode::NOT_FOUND, "topic_not_found"),
            Self::NotFound => return ApiError::channel_not_found().into_response(),
            Self::OrganizationUnavailable => {
                return ApiError::organization_unavailable().into_response();
            }
            Self::Conflict => (
                StatusCode::CONFLICT,
                "client message id reused with different body, channel, Topic or reply target",
            ),
            Self::Internal(error) => return ApiError::from(error).into_response(),
            Self::DmDatabase(error) => return ApiError::from(error).into_response(),
            Self::PreparationFailed => {
                crate::observability::internal_failure("other", "send_preparation");
                (StatusCode::INTERNAL_SERVER_ERROR, "internal error")
            }
            Self::ReplayedFailure | Self::SendOutcomeUnknown => {
                crate::observability::internal_failure("other", "send_replay");
                (StatusCode::INTERNAL_SERVER_ERROR, "internal error")
            }
            Self::Throttled(seconds) => {
                return retry_later(StatusCode::TOO_MANY_REQUESTS, seconds, "send_rate_limited");
            }
            Self::LimiterSaturated => {
                return retry_later(
                    StatusCode::SERVICE_UNAVAILABLE,
                    1,
                    "send limiter unavailable",
                );
            }
            Self::SendAdmissionUnavailable => {
                crate::observability::admission(crate::observability::Admission::SendPreflightPool);
                return retry_later(
                    StatusCode::SERVICE_UNAVAILABLE,
                    rand::random_range(1..=5_u64),
                    "send admission unavailable",
                );
            }
            rejection @ (Self::AdmissionRejected | Self::ProjectionAdmissionRejected) => {
                return retry_later(
                    StatusCode::SERVICE_UNAVAILABLE,
                    rand::random_range(1..=5_u64),
                    match rejection {
                        Self::ProjectionAdmissionRejected => "projection admission unavailable",
                        _ => "send admission unavailable",
                    },
                );
            }
        };
        (
            status,
            no_store_json(ErrorBody {
                error: error.into(),
            }),
        )
            .into_response()
    }
}

fn retry_later(status: StatusCode, seconds: u64, error: &str) -> Response {
    (
        status,
        [
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::RETRY_AFTER, seconds.to_string()),
        ],
        Json(ErrorBody {
            error: error.into(),
        }),
    )
        .into_response()
}

impl From<crate::channels::dms::SendError> for MessageError {
    fn from(error: crate::channels::dms::SendError) -> Self {
        match error {
            crate::channels::dms::SendError::Denied(error) => dm_error(error),
            crate::channels::dms::SendError::Db(error) => Self::DmDatabase(error),
        }
    }
}

pub(super) fn dm_error(error: ApiError) -> MessageError {
    match error.2 {
        Some(ApiErrorDetail::OrganizationUnavailable) => MessageError::OrganizationUnavailable,
        Some(ApiErrorDetail::ChannelNotFound) => MessageError::NotFound,
        Some(ApiErrorDetail::DmPeerDeactivated) => MessageError::DmPeerDeactivated,
        Some(ApiErrorDetail::DmPeerAccessLapsed) => MessageError::DmPeerAccessLapsed,
        _ => InternalError::Invariant.into(),
    }
}

#[cfg(test)]
mod tests;
