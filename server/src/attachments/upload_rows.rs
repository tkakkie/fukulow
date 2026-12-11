use super::{Intent, content::Image};
use crate::blobs::BlobKey;
use sqlx::PgConnection;
use uuid::Uuid;

const LEASE_MS: i64 = 5 * 60 * 1000;
const RETENTION_MS: i64 = 24 * 60 * 60 * 1000;

#[derive(sqlx::FromRow)]
pub(super) struct Attempt {
    pub(super) id: Uuid,
    pub(super) channel_id: Uuid,
    pub(super) content_length: i64,
    pub(super) file_name: Option<String>,
    pub(super) inline_type: Option<String>,
    pub(super) width: Option<i32>,
    pub(super) height: Option<i32>,
    pub(super) state: String,
    pub(super) cleanup_result: Option<String>,
    pub(super) expired: Option<bool>,
}

pub(super) async fn find(
    conn: &mut PgConnection,
    intent: &Intent,
) -> Result<Option<Attempt>, sqlx::Error> {
    sqlx::query_as(
        "SELECT id, channel_id, content_length, file_name, inline_type, width, height, state, cleanup_result,
                expires_at_ms <= (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS expired
           FROM (
               SELECT id, channel_id, content_length, file_name, inline_type, width, height,
                      state, cleanup_result, expires_at_ms
                 FROM public.attachments
                WHERE organization_id = $1 AND uploader = $2 AND client_upload_id = $3
                  FOR SHARE
           ) AS locked_attempt",
    )
    .bind(intent.org)
    .bind(intent.uploader)
    .bind(intent.client_id)
    .fetch_optional(&mut *conn)
    .await
}

pub(super) async fn receipt(
    conn: &mut PgConnection,
    intent: &Intent,
) -> Result<Option<(String, Option<Vec<u8>>)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT result, intent_digest FROM public.attachment_upload_receipts
          WHERE organization_id = $1 AND uploader = $2 AND client_upload_id = $3",
    )
    .bind(intent.org)
    .bind(intent.uploader)
    .bind(intent.client_id)
    .fetch_optional(conn)
    .await
}

pub(super) async fn insert_pending(
    conn: &mut PgConnection,
    intent: &Intent,
    id: Uuid,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
            "INSERT INTO public.attachments
                (organization_id, id, channel_id, uploader, client_upload_id, content_length, file_name)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (organization_id, uploader, client_upload_id) DO NOTHING",
        )
        .bind(intent.org)
        .bind(id)
        .bind(intent.channel)
        .bind(intent.uploader)
        .bind(intent.client_id)
        .bind(intent.length)
        .bind(&intent.name)
        .execute(&mut *conn)
        .await?;

    Ok(result.rows_affected() == 1)
}

pub(super) async fn mark_uploading(
    conn: &mut PgConnection,
    org: Uuid,
    id: Uuid,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE public.attachments SET state = 'uploading',
                    expires_at_ms = (extract(epoch FROM clock_timestamp()) * 1000)::bigint + $3
              WHERE organization_id = $1 AND id = $2 AND state = 'pending'",
    )
    .bind(org)
    .bind(id)
    .bind(LEASE_MS)
    .execute(conn)
    .await?;

    Ok(result.rows_affected() == 1)
}

pub(super) async fn mark_ready(
    conn: &mut PgConnection,
    key: BlobKey,
    hash: [u8; 32],
    image: Option<Image>,
) -> Result<Option<i64>, sqlx::Error> {
    sqlx::query_scalar(
            "UPDATE public.attachments SET state = 'ready', sha256 = $3, inline_type = $4, width = $5, height = $6,
                    expires_at_ms = (extract(epoch FROM clock_timestamp()) * 1000)::bigint + $7
              WHERE organization_id = $1 AND id = $2 AND state = 'uploading'
                AND expires_at_ms > (extract(epoch FROM clock_timestamp()) * 1000)::bigint
              RETURNING content_length",
        )
        .bind(key.organization_id)
        .bind(key.attachment_id)
        .bind(hash.as_slice())
        .bind(image.map(|value| value.media_type))
        .bind(image.map(|value| value.width as i32))
        .bind(image.map(|value| value.height as i32))
        .bind(RETENTION_MS)
        .fetch_optional(&mut *conn)
        .await
}
