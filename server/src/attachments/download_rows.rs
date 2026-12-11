use std::time::Duration;

use super::download::Metadata;
use crate::{blobs::BlobKey, channels, messages::attachment_message::LIVE_MESSAGES_SQL};
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) async fn set_handoff_timeout(
    conn: &mut PgConnection,
    remaining: Duration,
) -> Result<(), sqlx::Error> {
    // PostgreSQL can keep waiting for a lock after the client socket is dropped.
    let milliseconds = remaining.as_nanos().div_ceil(1_000_000);
    sqlx::query("SELECT set_config('transaction_timeout', $1, true)")
        .bind(format!("{milliseconds}ms"))
        .execute(conn)
        .await?;
    Ok(())
}

pub(super) async fn visible(
    conn: &mut PgConnection,
    key: BlobKey,
    member: (Uuid, i64),
) -> Result<Option<Metadata>, sqlx::Error> {
    let visibility = channels::correlated_visibility_sql("a.channel_id");
    sqlx::query_as(&format!(
        "SELECT a.channel_id, a.message_id, a.file_name, a.content_length, a.inline_type, a.sha256
         FROM public.attachments a
         WHERE a.organization_id=$1 AND a.id=$4 AND a.state='bound'
           AND (SELECT visible FROM ({visibility}) v)
           AND EXISTS (SELECT 1 FROM ({LIVE_MESSAGES_SQL}) m
                       WHERE m.channel_id=a.channel_id AND m.id=a.message_id)"
    ))
    .bind(key.organization_id)
    .bind(member.0)
    .bind(member.1)
    .bind(key.attachment_id)
    .fetch_optional(conn)
    .await
}

#[cfg(test)]
pub(super) async fn bind_for_test(
    pool: &sqlx::PgPool,
    key: BlobKey,
    message: Uuid,
) -> Result<bool, sqlx::Error> {
    use super::durable;
    durable(pool, key.organization_id, async |conn| {
        sqlx::query(
            "UPDATE public.attachments SET state='bound', message_id=$3, expires_at_ms=NULL
             WHERE organization_id=$1 AND id=$2 AND state='ready'
               AND expires_at_ms > (extract(epoch FROM clock_timestamp()) * 1000)::bigint",
        )
        .bind(key.organization_id)
        .bind(key.attachment_id)
        .bind(message)
        .execute(conn)
        .await
        .map(|result| result.rows_affected() == 1)
    })
    .await
}
