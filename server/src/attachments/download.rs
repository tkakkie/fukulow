use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{body::Body, http::StatusCode, response::Response};
use sqlx::{PgConnection, PgPool};
use tokio::{
    fs::File,
    io::{AsyncSeekExt, SeekFrom},
    sync::oneshot,
    time::{Instant, timeout_at},
};
use uuid::Uuid;

use super::{
    Limits, Uploads,
    download_admission::{Admission, Permit},
    download_rows, download_stream, ledger, storage_failure, unavailable,
};
use crate::{
    auth::{ApiError, scoped_session::ScopedSession},
    blobs::{BlobKey, BlobStore},
    database,
    messages::attachment_message,
};

#[derive(Clone, Copy)]
pub struct DownloadLimits {
    pub member_concurrent: u32,
    pub process_concurrent: u32,
    pub deadline_seconds: u64,
    pub class_b_monthly: i64,
}

impl Default for DownloadLimits {
    fn default() -> Self {
        Self {
            member_concurrent: 2,
            process_concurrent: 16,
            deadline_seconds: 60,
            class_b_monthly: 1_000_000,
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct Downloads {
    pub(super) limits: DownloadLimits,
    admission: Arc<Mutex<Admission>>,
}

#[derive(PartialEq, sqlx::FromRow)]
pub(super) struct Metadata {
    channel_id: Uuid,
    message_id: Uuid,
    pub(super) file_name: Option<String>,
    pub(super) content_length: i64,
    pub(super) inline_type: Option<String>,
    pub(super) sha256: Vec<u8>,
}

pub(super) async fn authorize(
    pool: &PgPool,
    session: &ScopedSession,
    key: BlobKey,
) -> Result<(Uuid, Metadata), ApiError> {
    database::organization_read_only(pool, key.organization_id, async |conn| {
        visible(conn, session, key).await
    })
    .await
}

async fn visible(
    conn: &mut PgConnection,
    session: &ScopedSession,
    key: BlobKey,
) -> Result<(Uuid, Metadata), ApiError> {
    let member = session
        .member(conn, key.organization_id)
        .await?
        .ok_or_else(not_found)?;
    let metadata = download_rows::visible(conn, key, member)
        .await?
        .ok_or_else(not_found)?;
    Ok((member.0, metadata))
}

pub(super) async fn handoff(
    pool: PgPool,
    session: ScopedSession,
    key: BlobKey,
    authorized: (Uuid, Metadata),
    deadline: Option<Instant>,
    response: impl FnOnce(Metadata) -> Result<Response, ApiError> + Send + 'static,
) -> Result<Response, ApiError> {
    let (send, receive) = oneshot::channel();
    let check = tokio::spawn(async move {
        let transaction =
            database::organization_detached(&pool, key.organization_id, async move |conn| {
                if let Some(deadline) = deadline {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        return Err(unavailable());
                    }
                    download_rows::set_handoff_timeout(conn, remaining).await?;
                }
                let (_, metadata) = &authorized;
                // READ COMMITTED rechecks the tombstone if Delete already holds the row.
                if !attachment_message::lock_live(
                    conn,
                    key.organization_id,
                    metadata.channel_id,
                    metadata.message_id,
                )
                .await?
                    || visible(conn, &session, key).await? != authorized
                {
                    return Err(not_found());
                }
                // Publish the response before releasing the lock, without awaiting
                // blob I/O or network streaming in this transaction.
                if !send.is_closed() {
                    let _ = send.send(response(authorized.1));
                }
                Ok(())
            });
        match deadline {
            Some(deadline) => timeout_at(deadline, transaction)
                .await
                .map_err(|_| unavailable())?,
            None => transaction.await,
        }
    });
    match receive.await {
        Ok(response) => response,
        Err(_) => {
            check.await.map_err(|_| ApiError::internal())??;
            Err(ApiError::internal())
        }
    }
}

fn not_found() -> ApiError {
    ApiError(StatusCode::NOT_FOUND, "attachment_not_found", None)
}

pub(super) struct Download {
    reader: File,
    deadline: Instant,
    permit: Permit,
}

impl Download {
    pub(super) fn into_body(self, length: u64, head: bool) -> Result<Body, ApiError> {
        if Instant::now() >= self.deadline {
            return Err(unavailable());
        }
        if head || length == 0 {
            return Ok(Body::empty());
        }
        Ok(download_stream::body(
            self.reader,
            length,
            self.deadline,
            self.permit,
        ))
    }
}

impl Uploads {
    pub(super) fn download_deadline(&self) -> Instant {
        Instant::now() + Duration::from_secs(self.downloads.limits.deadline_seconds)
    }

    pub(super) async fn prepare_download(
        &self,
        pool: &PgPool,
        key: BlobKey,
        member: Uuid,
        content_length: u64,
        start: u64,
        deadline: Instant,
    ) -> Result<Download, ApiError> {
        let limits = self.downloads.limits;
        let permit = Permit::acquire(
            &self.downloads.admission,
            (key.organization_id, member),
            limits,
        )?;
        timeout_at(deadline, async {
            let class_b = Limits::new(limits.class_b_monthly, 60, 10).ok_or_else(unavailable)?;
            if !ledger::allows_local_download(pool, class_b)
                .await
                .map_err(|_| unavailable())?
            {
                return Err(unavailable());
            }
            Ok(())
        })
        .await
        .map_err(|_| unavailable())??;

        let store = self.store.clone();
        // Dropping the join handle leaves the filesystem job running with its
        // slot until open, stat and seek have finished.
        let open = tokio::spawn(async move {
            let mut reader = store.open(key).await.map_err(storage_failure)?;
            let metadata = reader.metadata().await.map_err(storage_failure)?;
            if !metadata.is_file() || metadata.len() != content_length {
                return Err(storage_failure(std::io::Error::other(
                    "attachment size mismatch",
                )));
            }
            if start != 0 {
                reader
                    .seek(SeekFrom::Start(start))
                    .await
                    .map_err(storage_failure)?;
            }
            Ok(Download {
                reader,
                deadline,
                permit,
            })
        });
        timeout_at(deadline, open)
            .await
            .map_err(|_| unavailable())?
            .map_err(|error| storage_failure(error.into()))?
    }
}
