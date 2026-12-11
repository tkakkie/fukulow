use super::{Removal, Uploads, expiry_rows, storage_failure};
use crate::{
    auth::{ApiError, organizations::next_maintenance_organization},
    blobs::{BlobKey, BlobStore},
};
use sqlx::PgPool;
use std::{future::Future, time::Duration};
use uuid::Uuid;

const BATCH: i64 = 16;

pub(super) async fn run(uploads: &Uploads, pool: &PgPool, cancelled: impl Future<Output = ()>) {
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    tokio::pin!(cancelled);
    let mut cursor = Cursor::default();
    loop {
        tokio::select! {
            biased;
            _ = &mut cancelled => break,
            _ = tick.tick() => {
                if sweep(uploads, pool, &mut cursor).await.is_err() {
                    tracing::warn!(target: "fukulow", event = "attachment_sweep_failed");
                }
            }
        }
    }
}

#[derive(Default)]
pub(super) struct Cursor {
    org: Option<Uuid>,
    position: Option<(i64, Uuid, i64)>,
}

pub(super) async fn sweep(
    uploads: &Uploads,
    pool: &PgPool,
    cursor: &mut Cursor,
) -> Result<(), ApiError> {
    if cursor.position.is_none() {
        cursor.org = next_maintenance_organization(pool, cursor.org).await?;
    }
    let Some(org) = cursor.org else {
        return Ok(());
    };
    // Freeze the cutoff for this Organization's traversal so new expirations
    // cannot hold the cursor here indefinitely.
    let (after_ms, after_id, cutoff) = cursor
        .position
        .map_or((i64::MIN, Uuid::nil(), None), |(ms, id, cutoff)| {
            (ms, id, Some(cutoff))
        });
    let due = expiry_rows::due(pool, org, after_ms, after_id, cutoff, BATCH).await?;

    let mut failed = false;
    for &(_, id, _) in &due {
        let key = BlobKey {
            organization_id: org,
            attachment_id: id,
        };
        match uploads.store.try_upload_lock(id).await {
            Ok(Some(_lock)) => {
                if let Err(_error) = remove(uploads, pool, key, Removal::Expired).await {
                    failed = true;
                }
            }
            Ok(None) => {}
            Err(error) => {
                storage_failure(error);
                failed = true;
            }
        }
    }
    // Advance even past busy or failed keys. A full traversal revisits them.
    cursor.position = if due.len() as i64 == BATCH {
        due.last().copied()
    } else {
        None
    };
    if failed {
        return Err(super::unavailable());
    }
    Ok(())
}

pub(super) async fn remove(
    uploads: &Uploads,
    pool: &PgPool,
    key: BlobKey,
    reason: Removal,
) -> Result<(), ApiError> {
    let permitted = expiry_rows::permit_removal(pool, key, reason).await?;
    if !permitted {
        return Ok(());
    }

    uploads.store.delete(key).await.map_err(storage_failure)?;

    expiry_rows::record_removal(pool, key).await?;
    Ok(())
}
