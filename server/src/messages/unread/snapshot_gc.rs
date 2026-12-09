use std::{future::Future, time::Duration};

use sqlx::PgPool;
use uuid::Uuid;

use crate::database;

const PERIOD: Duration = Duration::from_secs(60);
const VISIT_BATCHES: usize = 4;

type SnapshotKey = (Uuid, i64, Uuid);

pub async fn run(pool: PgPool, cancelled: impl Future<Output = ()>) {
    let mut interval = tokio::time::interval(PERIOD);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    tokio::pin!(cancelled);
    let mut previous_org = None;
    let mut active_org = None;
    let mut after = None;
    loop {
        tokio::select! {
            biased;
            _ = &mut cancelled => return,
            _ = interval.tick() => {}
        }
        let result = async {
            if active_org.is_none() {
                active_org =
                    sqlx::query_scalar("SELECT public.unread_snapshot_gc_organization($1)")
                        .bind(previous_org)
                        .fetch_one(&pool)
                        .await?;
                if active_org.is_none() {
                    previous_org = None;
                }
            }
            if let Some(org) = active_org {
                for _ in 0..VISIT_BATCHES {
                    after = batch(&pool, org, after).await?;
                    if after.is_none() {
                        previous_org = Some(org);
                        active_org = None;
                        break;
                    }
                }
            }
            Ok::<_, database::InternalError>(())
        }
        .await;
        if result.is_err() {
            tracing::warn!(target: "fukulow", event = "unread_snapshot_gc_failed");
            previous_org = active_org.take();
            after = None;
        }
    }
}

pub(in crate::messages) async fn batch(
    pool: &PgPool,
    organization: Uuid,
    after: Option<SnapshotKey>,
) -> Result<Option<SnapshotKey>, database::InternalError> {
    database::organization(pool, organization, async |tx| {
        sqlx::query_as("SELECT * FROM public.unread_snapshot_gc($1, $2, $3, $4)")
            .bind(organization)
            .bind(after.map(|key| key.0))
            .bind(after.map(|key| key.1))
            .bind(after.map(|key| key.2))
            .fetch_optional(tx)
            .await
    })
    .await
    .map_err(Into::into)
}
