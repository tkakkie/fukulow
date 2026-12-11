use super::{Counter, Intent, Limits, UploadLimits, ledger, unavailable};
use crate::auth::ApiError;
use axum::http::StatusCode;
use sqlx::PgConnection;
use uuid::Uuid;

pub(super) async fn reserve(
    conn: &mut PgConnection,
    intent: &Intent,
    limits: UploadLimits,
) -> Result<(), ApiError> {
    sqlx::query(
        "INSERT INTO public.attachment_quotas (organization_id) VALUES ($1) ON CONFLICT DO NOTHING",
    )
    .bind(intent.org)
    .execute(&mut *conn)
    .await?;
    let updated = sqlx::query(
        "UPDATE public.attachment_quotas SET reserved_bytes = reserved_bytes + $2
          WHERE organization_id = $1 AND $2 <= $3 - used_bytes - reserved_bytes",
    )
    .bind(intent.org)
    .bind(intent.length)
    .bind(limits.organization_bytes)
    .execute(&mut *conn)
    .await?;
    if updated.rows_affected() == 0 {
        return Err(ApiError(StatusCode::CONFLICT, "attachment_quota", None));
    }
    // The quota row serializes this count with other reservations in the Organization.
    let unbound: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM (
           SELECT 1 FROM public.attachments WHERE organization_id = $1 AND uploader = $2
             AND state IN ('uploading', 'ready', 'deleting') LIMIT $3
         ) AS uploads",
    )
    .bind(intent.org)
    .bind(intent.uploader)
    .bind(limits.member_unbound)
    .fetch_one(&mut *conn)
    .await?;
    if unbound >= limits.member_unbound {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "attachment_unbound_limit",
            None,
        ));
    }
    // Local fs spends no provider operations. The same durable ledger caps local storage.
    let storage = Limits::new(limits.storage_bytes, limits.storage_bytes, 4 * 1024 * 1024)
        .ok_or_else(unavailable)?;
    let allowed = if intent.length == 0 {
        ledger::allows_empty_upload(conn, limits.storage_bytes).await?
    } else {
        ledger::reserve_in_transaction(conn, Counter::Storage, intent.length, storage)
            .await?
            .is_some()
    };
    if !allowed {
        return Err(unavailable());
    }
    Ok(())
}

pub(super) async fn charge(
    conn: &mut PgConnection,
    organization: Uuid,
    bytes: i64,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE public.attachment_quotas
            SET reserved_bytes = reserved_bytes - $2, used_bytes = used_bytes + $2
          WHERE organization_id = $1",
    )
    .bind(organization)
    .bind(bytes)
    .execute(conn)
    .await?;
    Ok(())
}

pub(super) async fn release(
    conn: &mut PgConnection,
    organization: Uuid,
    bytes: i64,
    published: bool,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE public.attachment_quotas
            SET reserved_bytes = reserved_bytes - CASE WHEN $3 THEN 0 ELSE $2 END,
                used_bytes = used_bytes - CASE WHEN $3 THEN $2 ELSE 0 END
          WHERE organization_id = $1",
    )
    .bind(organization)
    .bind(bytes)
    .bind(published)
    .execute(&mut *conn)
    .await?;
    ledger::release_local_storage(conn, bytes).await
}
