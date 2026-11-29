use super::super::{channel, member};
use crate::messages::receipts::{self, Purge, ReclaimOutcome};
use sqlx::PgPool;
use std::{collections::VecDeque, time::Duration};
use tracing::instrument::WithSubscriber;
use uuid::Uuid;

async fn organizations(pool: &PgPool, count: u128) -> Vec<Uuid> {
    let ids: Vec<_> = (1..=count).map(Uuid::from_u128).collect();
    sqlx::query(
        "INSERT INTO organizations (organization_id, name)
         SELECT id, 'Organization' FROM unnest($1::uuid[]) AS org(id)",
    )
    .bind(&ids)
    .execute(pool)
    .await
    .unwrap();
    ids
}

async fn seed(pool: &PgPool, org: Uuid, expired: i32, fresh: i32) {
    let actor = Uuid::new_v4();
    let channel_id = Uuid::new_v4();
    member(pool, org, actor).await;
    channel(pool, org, channel_id, actor, false).await;
    sqlx::query(
        "INSERT INTO operation_receipts (organization_id, actor, operation_id, kind, channel_id,
                                        target_id, intent_digest, outcome_version, outcome_deleted, created_at)
         SELECT $1, $2, gen_random_uuid(), 'edit', $3, gen_random_uuid(), sha256('x'::bytea), 1, false,
                CASE WHEN n <= $4 THEN now() - interval '8 days' ELSE now() END
         FROM generate_series(1, $4 + $5) AS n",
    )
    .bind(org)
    .bind(actor)
    .bind(channel_id)
    .bind(expired)
    .bind(fresh)
    .execute(pool)
    .await
    .unwrap();
}

async fn remaining(pool: &PgPool, org: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM operation_receipts WHERE organization_id=$1")
        .bind(org)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn tick(purge: &mut Purge, pool: &PgPool) -> ReclaimOutcome {
    // Drive the scheduler without waiting on the periodic timer.
    purge
        .tick(pool, Duration::from_secs(30), Duration::from_secs(60))
        .await
}

async fn assert_reclamation(
    pool: &PgPool,
    app: &PgPool,
    purge: &mut Purge,
    expected: &mut VecDeque<(Uuid, i64)>,
) -> bool {
    let (slots, timed_out) = match tick(purge, app).await {
        ReclaimOutcome::Complete => (10, None),
        ReclaimOutcome::BatchTimedOut {
            organization,
            committed_batches,
        } => {
            assert!(committed_batches < 10);
            (committed_batches, Some(organization))
        }
        ReclaimOutcome::Failed => panic!("receipt reclamation failed"),
    };
    for _ in 0..slots {
        let Some((org, rows)) = expected.pop_front() else {
            assert!(timed_out.is_none(), "committed batch without queued rows");
            break;
        };
        if rows >= 1_000 {
            expected.push_back((org, rows - 1_000));
        } else {
            assert_eq!(remaining(pool, org).await, 0, "{org}");
        }
    }
    if let Some(org) = timed_out {
        let attempted = expected.pop_front().unwrap();
        assert_eq!(attempted.0, org);
        assert!(purge.is_queued(org), "{org} must stay queued after abort");
        expected.push_back(attempted);
    }
    for &(org, rows) in expected.iter() {
        assert_eq!(remaining(pool, org).await, rows, "{org}");
    }
    timed_out.is_some()
}

async fn finish_reclamation(
    pool: &PgPool,
    app: &PgPool,
    purge: &mut Purge,
    expected: &mut VecDeque<(Uuid, i64)>,
) {
    for _ in 0..10 {
        if expected.is_empty() {
            break;
        }
        assert_reclamation(pool, app, purge, expected).await;
    }
    assert!(expected.is_empty(), "later ticks must drain the queue");
}

#[fukulow_test::test]
async fn purge_drains_busy_organization_among_idle_ones(pool: PgPool) {
    let org = *organizations(&pool, 97).await.last().unwrap();
    seed(&pool, org, 20_123, 0).await;
    let app = crate::test_app_pool(pool.clone()).await;
    let mut purge = Purge::default();
    // UUID order places the busy Organization behind 96 idle Organizations.
    for _ in 0..3 {
        assert_eq!(tick(&mut purge, &app).await, ReclaimOutcome::Complete);
        assert_eq!(remaining(&pool, org).await, 20_123);
    }
    let mut expected = VecDeque::from([(org, 20_123)]);
    let mut timed_out = false;
    // Three completed ticks leave 10,123, then 123, then zero rows.
    for _ in 0..3 {
        timed_out |= assert_reclamation(&pool, &app, &mut purge, &mut expected).await;
    }
    if timed_out {
        finish_reclamation(&pool, &app, &mut purge, &mut expected).await;
    }
    assert!(expected.is_empty());
}

#[fukulow_test::test]
async fn purge_rotates_backlogged_organizations_across_ticks(pool: PgPool) {
    let orgs = organizations(&pool, 11).await;
    seed(&pool, orgs[0], 20_000, 0).await;
    for &org in &orgs[1..] {
        seed(&pool, org, 1_001, 0).await;
    }
    let app = crate::test_app_pool(pool.clone()).await;
    let mut purge = Purge::default();
    let mut expected = std::iter::once((orgs[0], 20_000))
        .chain(orgs[1..].iter().map(|&org| (org, 1_001)))
        .collect();
    // The last Organization misses the first ten turns and leads the next tick.
    let first_timed_out = assert_reclamation(&pool, &app, &mut purge, &mut expected).await;
    let second_timed_out = assert_reclamation(&pool, &app, &mut purge, &mut expected).await;
    if first_timed_out || second_timed_out {
        finish_reclamation(&pool, &app, &mut purge, &mut expected).await;
    }
}

#[fukulow_test::test]
async fn purge_resumes_discovery_after_probe_timeout(pool: PgPool) {
    // The next tick can reach Organization 33 only if the blocked probe used its turn.
    let orgs = organizations(&pool, 34).await;
    let (later, beyond_limit) = (orgs[32], orgs[33]);
    for org in [later, beyond_limit] {
        seed(&pool, org, 1, 0).await;
    }
    let app = crate::test_app_pool(pool.clone()).await;
    let mut lock = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE operation_receipts IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();

    let mut purge = Purge::default();
    tick(&mut purge, &app).await;
    lock.rollback().await.unwrap();
    assert_eq!(remaining(&pool, later).await, 1);

    tick(&mut purge, &app).await;
    assert_eq!(remaining(&pool, later).await, 0);
    assert_eq!(remaining(&pool, beyond_limit).await, 1);
}

#[fukulow_test::test]
async fn purge_keeps_timed_out_batch_queued(pool: PgPool) {
    // Three discovery ticks cover disjoint ranges, so only the queue can retry the first batch.
    let orgs = organizations(&pool, 96).await;
    let (blocked, queued, later) = (orgs[0], orgs[1], orgs[32]);
    for org in [blocked, queued, later] {
        seed(&pool, org, 1, 0).await;
    }
    let app = crate::test_app_pool(pool.clone()).await;
    let lock = block_receipt_delete(&pool, blocked).await;

    let mut purge = Purge::default();
    tick(&mut purge, &app).await;
    assert_eq!(remaining(&pool, queued).await, 1);
    tick(&mut purge, &app).await;
    assert_eq!(remaining(&pool, blocked).await, 1);
    assert_eq!(remaining(&pool, queued).await, 0);

    lock.rollback().await.unwrap();
    tick(&mut purge, &app).await;
    assert_eq!(remaining(&pool, later).await, 0);
    assert_eq!(remaining(&pool, blocked).await, 0);
}

async fn block_receipt_delete(
    pool: &PgPool,
    blocked: Uuid,
) -> sqlx::Transaction<'static, sqlx::Postgres> {
    sqlx::raw_sql(&format!(
        "CREATE FUNCTION block_receipt_delete() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN PERFORM pg_advisory_xact_lock(883); RETURN OLD; END $$;
         CREATE TRIGGER block_receipt_delete BEFORE DELETE ON operation_receipts
         FOR EACH ROW WHEN (OLD.organization_id = '{blocked}')
         EXECUTE FUNCTION block_receipt_delete();"
    ))
    .execute(pool)
    .await
    .unwrap();
    let mut lock = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(883)")
        .execute(&mut *lock)
        .await
        .unwrap();

    lock
}

#[fukulow_test::test]
async fn purge_reports_batch_timeout(pool: PgPool) {
    let orgs = organizations(&pool, 64).await;
    let (first, blocked, next) = (orgs[0], orgs[1], orgs[2]);
    for org in [first, blocked, next] {
        seed(&pool, org, 1, 0).await;
    }
    let app = crate::test_app_pool(pool.clone()).await;
    let lock = block_receipt_delete(&pool, blocked).await;
    let output = crate::observability::tests::Capture::default();
    let mut purge = Purge::default();
    assert_eq!(
        tick(&mut purge, &app)
            .with_subscriber(output.subscriber())
            .await,
        ReclaimOutcome::BatchTimedOut {
            organization: blocked,
            committed_batches: 1,
        }
    );
    let events = output.events();
    assert_eq!(events.len(), 1, "{}", output.text());
    assert_eq!(events[0]["fields"]["event"], "receipt_purge_batch_timeout");
    assert_eq!(events[0]["fields"]["committed_batches"], 1);
    assert!(purge.is_queued(blocked));
    assert_eq!(remaining(&pool, first).await, 0);
    assert_eq!(remaining(&pool, blocked).await, 1);
    assert_eq!(remaining(&pool, next).await, 1);

    lock.rollback().await.unwrap();
    assert_eq!(tick(&mut purge, &app).await, ReclaimOutcome::Complete);
    assert_eq!(remaining(&pool, blocked).await, 0);
    assert_eq!(remaining(&pool, next).await, 0);
}

#[fukulow_test::test]
async fn purge_probe_and_batch_deny_foreign_and_unexpired_rows(pool: PgPool) {
    let orgs = organizations(&pool, 2).await;
    let (local, foreign) = (orgs[0], orgs[1]);
    seed(&pool, local, 0, 1).await;
    seed(&pool, foreign, 1, 0).await;
    let app = crate::test_app_pool(pool.clone()).await;

    assert!(!receipts::has_expired(&app, local).await.unwrap());
    assert_eq!(receipts::purge(&app, local).await.unwrap(), 0);
    assert_eq!(remaining(&pool, local).await, 1);
    assert_eq!(remaining(&pool, foreign).await, 1);
    assert!(receipts::has_expired(&app, foreign).await.unwrap());
    assert_eq!(receipts::purge(&app, foreign).await.unwrap(), 1);
    assert_eq!(remaining(&pool, local).await, 1);
}

#[fukulow_test::test]
async fn purge_skips_locked_receipt_until_next_sweep(pool: PgPool) {
    let org = organizations(&pool, 1).await[0];
    seed(&pool, org, 2, 0).await;
    let app = crate::test_app_pool(pool.clone()).await;
    let mut lock = pool.begin().await.unwrap();
    let locked: Uuid = sqlx::query_scalar(
        "SELECT operation_id FROM operation_receipts WHERE organization_id=$1
         ORDER BY created_at, actor, operation_id LIMIT 1 FOR UPDATE",
    )
    .bind(org)
    .fetch_one(&mut *lock)
    .await
    .unwrap();

    let mut purge = Purge::default();
    let output = crate::observability::tests::Capture::default();
    assert_eq!(
        tick(&mut purge, &app)
            .with_subscriber(output.receipt_purge_subscriber())
            .await,
        ReclaimOutcome::Complete
    );
    assert!(output.events().is_empty(), "{}", output.text());
    let survivors: Vec<Uuid> =
        sqlx::query_scalar("SELECT operation_id FROM operation_receipts WHERE organization_id=$1")
            .bind(org)
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(survivors, [locked]);

    lock.rollback().await.unwrap();
    assert_eq!(
        tick(&mut purge, &app)
            .with_subscriber(output.receipt_purge_subscriber())
            .await,
        ReclaimOutcome::Complete
    );
    let events = output.events();
    assert_eq!(events.len(), 1, "{}", output.text());
    assert_eq!(
        events[0]["target"],
        crate::observability::RECEIPT_PURGE_MEASUREMENT_TARGET
    );
    assert_eq!(
        events[0]["fields"],
        serde_json::json!({"event": "receipt_discovery_sweep"})
    );
    assert_eq!(remaining(&pool, org).await, 0);
}
