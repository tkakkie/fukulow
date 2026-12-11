use super::{
    Intent, Removal, Uploads, access, admission::Permit, content::Image, durable, quota,
    storage_failure, unavailable, upload_rows,
};
use crate::{
    auth::{ApiError, ApiErrorDetail, Auth},
    blobs::{BlobKey, fs::FsBlobStore},
};
use axum::http::StatusCode;
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, PgPool};
use std::time::Duration;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Serialize, ToSchema)]
pub(crate) struct UploadedAttachment {
    pub id: Uuid,
    pub file_name: String,
    pub content_length: i64,
    pub content_type: String,
    pub width: Option<i32>,
    pub height: Option<i32>,
}

impl upload_rows::Attempt {
    fn retry(self, intent: &Intent) -> Result<Start, ApiError> {
        if self.cleanup_result.as_deref() == Some("expired")
            || self.expired == Some(true) && self.state != "deleting"
        {
            return Err(Removal::Expired.error_for());
        }
        if self.channel_id != intent.channel
            || self.content_length != intent.length
            || self.file_name.as_deref() != Some(intent.name.as_str())
        {
            return Err(intent_conflict());
        }
        match self.state.as_str() {
            "ready" => Ok(Start::Replay(UploadedAttachment {
                id: self.id,
                file_name: intent.name.clone(),
                content_length: intent.length,
                content_type: self
                    .inline_type
                    .unwrap_or_else(|| "application/octet-stream".into()),
                width: self.width,
                height: self.height,
            })),
            "uploading" => Err(ApiError(
                StatusCode::CONFLICT,
                "upload_in_progress",
                Some(ApiErrorDetail::RetryAfter(Duration::from_secs(1))),
            )),
            "deleting" => Err(Removal::error(
                self.cleanup_result.as_deref().unwrap_or("expired"),
            )),
            _ => Err(Removal::Expired.error_for()),
        }
    }
}

impl UploadedAttachment {
    pub(super) fn new(id: Uuid, intent: &Intent, image: Option<Image>) -> Self {
        Self {
            id,
            file_name: intent.name.clone(),
            content_length: intent.length,
            content_type: image
                .map_or("application/octet-stream", |image| image.media_type)
                .into(),
            width: image.map(|image| image.width as i32),
            height: image.map(|image| image.height as i32),
        }
    }
}

pub(super) enum Start {
    Write(Uuid, std::fs::File, Permit),
    Replay(UploadedAttachment),
}

pub(super) async fn begin(
    pool: &PgPool,
    auth: &Auth,
    intent: &Intent,
    uploads: &Uploads,
) -> Result<Start, ApiError> {
    durable(pool, intent.org, async |conn| {
        access::authorize(conn, auth, intent).await?;

        if let Some(result) = retry(conn, intent).await? {
            return Ok(result);
        }
        if intent.length > uploads.limits.file_bytes {
            return Err(super::too_large());
        }
        let (id, lock) = locked_candidate(&uploads.store).await?;
        let inserted = upload_rows::insert_pending(conn, intent, id).await?;
        // If cleanup removed a competing row while INSERT waited, its receipt
        // is visible now. An error also rolls back any new pending row.
        check_receipt(conn, intent).await?;
        if !inserted {
            return retry(conn, intent).await?.ok_or_else(unavailable);
        }

        quota::reserve(conn, intent, uploads.limits).await?;
        if !upload_rows::mark_uploading(conn, intent.org, id).await? {
            return Err(ApiError::internal());
        }
        // An admission refusal rolls back the pending upload and its reservation.
        let permit = Permit::acquire(
            &uploads.admission,
            (intent.org, intent.uploader),
            uploads.limits,
        )?;
        Ok(Start::Write(id, lock, permit))
    })
    .await
}

async fn locked_candidate(store: &FsBlobStore) -> Result<(Uuid, std::fs::File), ApiError> {
    for _ in 0..4 {
        let id = Uuid::new_v4();
        if let Some(lock) = store.try_upload_lock(id).await.map_err(storage_failure)? {
            return Ok((id, lock));
        }
    }
    Err(unavailable())
}

async fn retry(conn: &mut PgConnection, intent: &Intent) -> Result<Option<Start>, ApiError> {
    let attempt = upload_rows::find(conn, intent).await?;
    if let Some(attempt) = attempt {
        return attempt.retry(intent).map(Some);
    }
    check_receipt(conn, intent).await?;
    Ok(None)
}

async fn check_receipt(conn: &mut PgConnection, intent: &Intent) -> Result<(), ApiError> {
    let receipt = upload_rows::receipt(conn, intent).await?;
    if let Some((result, digest)) = receipt {
        if digest.is_some_and(|stored| {
            stored != intent_digest(intent.channel, intent.length, &intent.name)
        }) {
            return Err(intent_conflict());
        }
        return Err(Removal::error(&result));
    }
    Ok(())
}

pub(super) fn intent_digest(channel: Uuid, length: i64, name: &str) -> [u8; 32] {
    let mut digest = Sha256::new();
    digest.update(channel.as_bytes());
    digest.update(length.to_be_bytes());
    digest.update(name.as_bytes());
    digest.finalize().into()
}

fn intent_conflict() -> ApiError {
    ApiError(StatusCode::CONFLICT, "upload_intent_conflict", None)
}

pub(super) async fn finish(
    pool: &PgPool,
    key: BlobKey,
    hash: [u8; 32],
    image: Option<Image>,
) -> Result<(), ApiError> {
    durable(pool, key.organization_id, async |conn| {
        let length = upload_rows::mark_ready(conn, key, hash, image).await?;
        quota::charge(
            conn,
            key.organization_id,
            length.ok_or_else(|| Removal::Expired.error_for())?,
        )
        .await?;
        Ok(())
    })
    .await
}
