use super::Intent;
use crate::{
    auth::{ApiError, Auth},
    channels::{dms::SendError, lock_message_access_with_peer_check},
};
use axum::http::StatusCode;
use sqlx::PgConnection;

pub(super) async fn authorize(
    conn: &mut PgConnection,
    auth: &Auth,
    intent: &Intent,
) -> Result<(), ApiError> {
    auth.require_current_session(conn).await?;
    let (archived, peer) = lock_message_access_with_peer_check(
        conn,
        intent.org,
        (intent.uploader, auth.membership_revision),
        intent.channel,
        true,
    )
    .await
    .map_err(|error| match error {
        SendError::Denied(error) => error,
        SendError::Db(error) => ApiError::from(error).classify_write_contention(),
    })?;
    if archived {
        return Err(ApiError(StatusCode::CONFLICT, "channel_archived", None));
    }
    peer
}
