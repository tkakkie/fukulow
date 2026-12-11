use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{body::Body, http::StatusCode};
use sqlx::PgPool;
use tokio::{
    io::{AsyncSeekExt, SeekFrom},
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

#[derive(sqlx::FromRow)]
pub(super) struct Metadata {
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
        let member = session
            .member(conn, key.organization_id)
            .await?
            .ok_or_else(not_found)?;
        let metadata = download_rows::visible(conn, key, member)
            .await?
            .ok_or_else(not_found)?;
        Ok((member.0, metadata))
    })
    .await
}

fn not_found() -> ApiError {
    ApiError(StatusCode::NOT_FOUND, "attachment_not_found", None)
}

impl Uploads {
    pub(super) async fn download_body(
        &self,
        pool: &PgPool,
        key: BlobKey,
        member: Uuid,
        content_length: u64,
        slice: (u64, u64),
        head: bool,
    ) -> Result<Body, ApiError> {
        let limits = self.downloads.limits;
        let permit = Permit::acquire(
            &self.downloads.admission,
            (key.organization_id, member),
            limits,
        )?;
        let deadline = Instant::now() + Duration::from_secs(limits.deadline_seconds);
        let reader = timeout_at(deadline, async {
            let class_b = Limits::new(limits.class_b_monthly, 60, 10).ok_or_else(unavailable)?;
            if !ledger::allows_local_download(pool, class_b)
                .await
                .map_err(|_| unavailable())?
            {
                return Err(unavailable());
            }
            let mut reader = self.store.open(key).await.map_err(storage_failure)?;
            let metadata = reader.metadata().await.map_err(storage_failure)?;
            if !metadata.is_file() || metadata.len() != content_length {
                return Err(storage_failure(std::io::Error::other(
                    "attachment size mismatch",
                )));
            }
            if slice.0 != 0 {
                reader
                    .seek(SeekFrom::Start(slice.0))
                    .await
                    .map_err(storage_failure)?;
            }
            Ok(reader)
        })
        .await
        .map_err(|_| unavailable())??;
        if head || slice.1 == 0 {
            return Ok(Body::empty());
        }
        Ok(download_stream::body(reader, slice.1, deadline, permit))
    }
}
