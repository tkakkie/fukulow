mod access;
mod admission;
mod content;
mod download;
mod download_admission;
pub(crate) mod download_handler;
mod download_range;
mod download_rows;
mod download_stream;
mod expiry_rows;
pub(crate) mod handler;
mod ledger;
mod quota;
mod reservation;
mod stream;
mod sweep;
mod transfer;
mod upload_rows;
pub(crate) mod uploads;

use std::{
    future::Future,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::http::StatusCode;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::{
    auth::{ApiError, ApiErrorDetail},
    blobs::{BlobKey, fs::FsBlobStore},
    shutdown::Work,
};

pub use download::DownloadLimits;
pub use ledger::reserve;
pub use reservation::{Counter, Limits, ReservationBlock};

#[derive(Clone, Copy)]
pub struct UploadLimits {
    pub file_bytes: i64,
    pub organization_bytes: i64,
    pub storage_bytes: i64,
    pub member_unbound: i64,
    pub member_concurrent: u32,
    pub process_concurrent: u32,
    pub member_per_minute: u32,
    pub process_per_minute: u32,
}

impl Default for UploadLimits {
    fn default() -> Self {
        Self {
            file_bytes: 25 * 1024 * 1024,
            organization_bytes: 5 * 1024 * 1024 * 1024,
            storage_bytes: 10 * 1024 * 1024 * 1024,
            member_unbound: 20,
            member_concurrent: 2,
            process_concurrent: 4,
            member_per_minute: 10,
            process_per_minute: 60,
        }
    }
}

#[derive(Clone)]
pub struct Uploads {
    store: FsBlobStore,
    limits: UploadLimits,
    admission: Arc<Mutex<admission::Admission>>,
    downloads: download::Downloads,
    pub(crate) work: Work,
}

impl Uploads {
    pub fn new(store: FsBlobStore, limits: UploadLimits) -> Self {
        Self {
            store,
            limits,
            admission: Default::default(),
            downloads: Default::default(),
            work: Default::default(),
        }
    }

    pub fn with_download_limits(mut self, limits: DownloadLimits) -> Self {
        self.downloads.limits = limits;
        self
    }

    pub async fn sweep_periodically(&self, pool: &PgPool, cancelled: impl Future<Output = ()>) {
        sweep::run(self, pool, cancelled).await;
    }
}

struct Intent {
    org: Uuid,
    channel: Uuid,
    uploader: Uuid,
    client_id: Uuid,
    length: i64,
    name: String,
}

impl Intent {
    fn key(&self, id: Uuid) -> BlobKey {
        BlobKey {
            organization_id: self.org,
            attachment_id: id,
        }
    }
}

#[derive(Clone, Copy)]
enum Removal {
    Expired,
    InvalidBody,
    Timeout,
    StorageError,
}

impl Removal {
    fn code(self) -> &'static str {
        match self {
            Self::Expired => "expired",
            Self::InvalidBody => "invalid_body",
            Self::Timeout => "timeout",
            Self::StorageError => "storage_error",
        }
    }

    fn error_for(self) -> ApiError {
        Self::error(self.code())
    }

    fn error(code: &str) -> ApiError {
        match code {
            "invalid_body" => ApiError(StatusCode::BAD_REQUEST, "invalid_upload_body", None),
            "timeout" => ApiError(StatusCode::REQUEST_TIMEOUT, "upload_timeout", None),
            "storage_error" => unavailable(),
            _ => ApiError(StatusCode::NOT_FOUND, "attachment_not_found", None),
        }
    }
}

fn too_large() -> ApiError {
    ApiError(StatusCode::PAYLOAD_TOO_LARGE, "attachment_too_large", None)
}

fn unavailable() -> ApiError {
    ApiError(
        StatusCode::SERVICE_UNAVAILABLE,
        "attachment_storage_unavailable",
        Some(ApiErrorDetail::RetryAfter(Duration::from_secs(1))),
    )
}

fn storage_failure(_: std::io::Error) -> ApiError {
    tracing::warn!(target: "fukulow", event = "attachment_storage_failed");
    unavailable()
}

// Acknowledged transitions must survive a database crash before filesystem I/O continues.
async fn durable<T, E>(
    pool: &PgPool,
    org: Uuid,
    operation: impl AsyncFnOnce(&mut PgConnection) -> Result<T, E>,
) -> Result<T, E>
where
    E: From<sqlx::Error>,
{
    crate::database::organization(pool, org, async |conn| {
        sqlx::query("SET LOCAL synchronous_commit = on")
            .execute(&mut *conn)
            .await?;
        operation(conn).await
    })
    .await
}

#[cfg(test)]
mod tests;
