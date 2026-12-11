use super::{Removal, durable, quota};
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
        let abandoned: Option<(i64, bool)> = sqlx::query_as(
            "UPDATE public.attachments SET state = 'abandoned', expires_at_ms = NULL
              WHERE organization_id = $1 AND id = $2 AND state = 'deleting'
              RETURNING content_length, sha256 IS NOT NULL AS charged",
        )
        .bind(org)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await?;
        if let Some((length, charged)) = abandoned {
            quota::release(conn, org, length, charged).await?;
        }
        Ok::<_, sqlx::Error>(())
    })
    .await
}
