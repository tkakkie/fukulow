use super::{Removal, durable, quota, uploads::intent_digest};
use crate::{blobs::BlobKey, database};
use sqlx::PgPool;
use uuid::Uuid;

pub(super) async fn due(
    pool: &PgPool,
    org: Uuid,
    after_ms: i64,
    after_id: Uuid,
    cutoff: Option<i64>,
    batch: i64,
) -> Result<Vec<(i64, Uuid, i64)>, sqlx::Error> {
    database::organization_read_only(pool, org, async |conn| {
        sqlx::query_as(
            "WITH clock AS (SELECT COALESCE($4, (extract(epoch FROM now()) * 1000)::bigint) AS cutoff)
             SELECT expires_at_ms, id, clock.cutoff FROM public.attachments CROSS JOIN clock
              WHERE organization_id = $1 AND (expires_at_ms, id) > ($2, $3)
                AND expires_at_ms <= clock.cutoff
              ORDER BY expires_at_ms, id LIMIT $5",
        )
        .bind(org)
        .bind(after_ms)
        .bind(after_id)
        .bind(cutoff)
        .bind(batch)
        .fetch_all(conn)
        .await
    })
    .await
}

pub(super) async fn permit_removal(
    pool: &PgPool,
    key: BlobKey,
    reason: Removal,
) -> Result<bool, sqlx::Error> {
    let org = key.organization_id;
    let id = key.attachment_id;
    durable(pool, org, async |conn| {
        sqlx::query_scalar::<_, bool>(
            "WITH changed AS (
                UPDATE public.attachments SET state = 'deleting', cleanup_result = $3,
                       expires_at_ms = (extract(epoch FROM clock_timestamp()) * 1000)::bigint
                 WHERE organization_id = $1 AND id = $2
                   AND ((state IN ('uploading', 'ready') AND $3 = 'expired'
                         AND expires_at_ms <= (extract(epoch FROM clock_timestamp()) * 1000)::bigint)
                     OR (state = 'uploading' AND $3 <> 'expired'))
                 RETURNING id
             )
             SELECT EXISTS (SELECT FROM changed) OR EXISTS (
                SELECT FROM public.attachments
                 WHERE organization_id = $1 AND id = $2 AND state = 'deleting'
             )",
        )
        .bind(org)
        .bind(id)
        .bind(reason.code())
        .fetch_one(conn)
        .await
    })
    .await
}

pub(super) async fn record_removal(pool: &PgPool, key: BlobKey) -> Result<(), sqlx::Error> {
    let org = key.organization_id;
    let id = key.attachment_id;
    durable(pool, org, async |conn| {
        let removed: Option<Deleted> = sqlx::query_as(
            "DELETE FROM public.attachments WHERE organization_id = $1 AND id = $2 AND state = 'deleting'
             RETURNING uploader, client_upload_id, channel_id, content_length, file_name,
                       sha256 IS NOT NULL AS charged, cleanup_result",
        )
        .bind(org)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await?;
        if let Some(row) = removed {
            let digest = if row.cleanup_result == "expired" {
                None
            } else {
                row.file_name.as_deref().map(|name| intent_digest(row.channel_id, row.content_length, name))
            };
            sqlx::query(
                "INSERT INTO public.attachment_upload_receipts
                    (organization_id, uploader, client_upload_id, result, intent_digest)
                 VALUES ($1, $2, $3, $4, $5)",
            )
            .bind(org)
            .bind(row.uploader)
            .bind(row.client_upload_id)
            .bind(row.cleanup_result)
            .bind(digest.as_ref().map(<[u8; 32]>::as_slice))
            .execute(&mut *conn)
            .await?;
            quota::release(conn, org, row.content_length, row.charged).await?;
        }
        Ok::<_, sqlx::Error>(())
    })
    .await
}

#[derive(sqlx::FromRow)]
struct Deleted {
    uploader: Uuid,
    client_upload_id: Uuid,
    channel_id: Uuid,
    content_length: i64,
    file_name: Option<String>,
    charged: bool,
    cleanup_result: String,
}
