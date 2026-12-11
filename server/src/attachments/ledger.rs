use super::reservation::{Clock, Counter, Limits, ReservationBlock, Usage};
use crate::database::{deployment_transaction, detached_query};
use sqlx::{PgConnection, PgPool};
use std::time::{Duration, Instant};

/// Charge a block before returning it. A failed or unconfirmed commit grants no block.
pub async fn reserve(
    pool: &PgPool,
    counter: Counter,
    units: i64,
    limits: Limits,
) -> Result<Option<ReservationBlock>, sqlx::Error> {
    // Anchor before the reservation request so its round trips and COMMIT
    // can only shorten the local lifetime.
    let before_request = Instant::now();
    let lifetime = deployment_transaction(pool, async |conn| {
        reserve_in_transaction(conn, counter, units, limits).await
    })
    .await?;
    let Some(lifetime) = lifetime else {
        return Ok(None);
    };
    let expires_at = before_request + lifetime;
    Ok((Instant::now() < expires_at).then_some(ReservationBlock {
        counter,
        units,
        expires_at,
    }))
}

pub(super) async fn reserve_in_transaction(
    conn: &mut PgConnection,
    counter: Counter,
    units: i64,
    limits: Limits,
) -> Result<Option<Duration>, sqlx::Error> {
    sqlx::query("SET LOCAL synchronous_commit = on")
        .execute(&mut *conn)
        .await?;
    let usage: Usage = sqlx::query_as(
        "SELECT usage_month, previous_spent, spent, next_spent,
                bucket_microtokens, bucket_stamp_us, resync_required
           FROM public.attachment_usage WHERE counter = $1 FOR NO KEY UPDATE",
    )
    .bind(counter.name())
    .fetch_one(&mut *conn)
    .await?;
    // A waiter must use the month and bucket time after taking the row lock.
    let clock = db_clock(conn).await?;
    let Some((usage, lifetime)) = usage.reserve(clock, counter, units, limits) else {
        return Ok(None);
    };
    sqlx::query(
        "UPDATE public.attachment_usage
            SET usage_month = $2, previous_spent = $3, spent = $4, next_spent = $5,
                bucket_microtokens = $6, bucket_stamp_us = $7
          WHERE counter = $1",
    )
    .bind(counter.name())
    .bind(usage.usage_month)
    .bind(usage.previous_spent)
    .bind(usage.spent)
    .bind(usage.next_spent)
    .bind(usage.bucket_microtokens)
    .bind(usage.bucket_stamp_us)
    .execute(conn)
    .await?;
    Ok(Some(lifetime))
}

// Empty local uploads spend no bytes but still require known usage below the cap.
pub(super) async fn allows_empty_upload(
    conn: &mut PgConnection,
    cap: i64,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT NOT resync_required AND spent < $1
           FROM public.attachment_usage WHERE counter = 'storage' FOR SHARE",
    )
    .bind(cap)
    .fetch_one(conn)
    .await
}

/// The fs backend honors the refusal fence without spending a billable operation.
pub(super) async fn allows_local_download(
    pool: &PgPool,
    limits: Limits,
) -> Result<bool, sqlx::Error> {
    #[derive(sqlx::FromRow)]
    struct Sample {
        #[sqlx(flatten)]
        usage: Usage,
        #[sqlx(flatten)]
        clock: Clock,
    }
    detached_query(pool, async |conn| {
        let Sample { usage, clock } = sqlx::query_as(&format!(
            "SELECT usage_month, previous_spent, spent, next_spent,
                    bucket_microtokens, bucket_stamp_us, resync_required, clock.*
             FROM public.attachment_usage CROSS JOIN ({DB_CLOCK_SQL}) clock
             WHERE counter = 'class_b'"
        ))
        .fetch_one(conn)
        .await?;
        Ok(usage.reserve(clock, Counter::ClassB, 1, limits).is_some())
    })
    .await
}

/// The fs backend proves deletion or absence under its publication fence.
pub(super) async fn release_local_storage(
    conn: &mut PgConnection,
    bytes: i64,
) -> Result<(), sqlx::Error> {
    if bytes == 0 {
        return Ok(());
    }
    sqlx::query("UPDATE public.attachment_usage SET spent = spent - $1 WHERE counter = 'storage'")
        .bind(bytes)
        .execute(conn)
        .await?;
    Ok(())
}

const DB_CLOCK_SQL: &str =
    "WITH sample AS MATERIALIZED (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now),
              utc AS (SELECT now, date_trunc('month', now) AS start FROM sample)
         SELECT (extract(epoch FROM now) * 1000000)::bigint AS now_us,
                (extract(year FROM start) * 12 + extract(month FROM start))::bigint AS month,
                (extract(epoch FROM start) * 1000000)::bigint AS month_start_us,
                (extract(epoch FROM start + interval '1 month') * 1000000)::bigint AS next_start_us
           FROM utc";

async fn db_clock(conn: &mut PgConnection) -> Result<Clock, sqlx::Error> {
    sqlx::query_as(DB_CLOCK_SQL).fetch_one(conn).await
}

#[cfg(test)]
mod tests;
