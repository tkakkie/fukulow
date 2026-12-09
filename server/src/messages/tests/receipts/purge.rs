use super::{organizations, seed};
use crate::messages::receipts::{self, Purge, ReclaimOutcome};
use sqlx::PgPool;
use std::{collections::VecDeque, time::Duration};
use tracing::instrument::WithSubscriber;
use uuid::Uuid;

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

#[fukulow_test::test]
async fn discovery_statement_count(pool: PgPool) {
    organizations(&pool, 32).await;
    let app = crate::test_app_pool(pool).await;
    let output = crate::observability::tests::Capture::default();
    let subscriber = tracing_subscriber::fmt()
        .json()
        .with_max_level(tracing::Level::DEBUG)
        .with_writer(output.clone())
        .finish();
    assert_eq!(
        tick(&mut Purge::default(), &app)
            .with_subscriber(subscriber)
            .await,
        ReclaimOutcome::Complete
    );

    // SQLx emits one event per execution, including transaction control.
    let events = output.events();
    assert!(
        !events.iter().any(|event| event["level"] == "WARN"),
        "{}",
        output.text()
    );
    let executions = events
        .iter()
        .filter(|event| event["target"] == "sqlx::query");
    let statements: Vec<_> = executions
        .clone()
        .flat_map(|event| {
            let fields = &event["fields"];
            let sql = fields["db.statement"].as_str().unwrap();
            let sql = if sql.is_empty() {
                fields["summary"].as_str().unwrap()
            } else {
                sql
            };
            sql.split(';')
                .map(str::trim)
                .filter(|part| !part.is_empty())
        })
        .collect();
    assert_eq!(statements.len(), 33);
    assert_eq!(executions.count(), 33);
    assert_eq!(
        statements
            .iter()
            .filter(|sql| sql.contains("fukulow_receipt_discovery_organizations"))
            .count(),
        1
    );
    assert_eq!(
        statements
            .iter()
            .filter(|sql| sql.contains("FROM operation_receipts"))
            .count(),
        32
    );
}

#[fukulow_test::test]
async fn purge_discovery_increments_sweep_once_per_wrap(pool: PgPool) {
    let orgs = organizations(&pool, 20).await;
    let app = crate::test_app_pool(pool).await;
    let mut purge = Purge::default();
    for sweep in 1..=3 {
        let output = crate::observability::tests::Capture::default();
        assert_eq!(
            tick(&mut purge, &app)
                .with_subscriber(output.receipt_purge_subscriber())
                .await,
            ReclaimOutcome::Complete
        );
        let events = output.events();
        let discoveries: Vec<_> = events
            .iter()
            .filter(|event| event["fields"]["phase"] == "discovery")
            .map(|event| {
                let fields = &event["fields"];
                (fields["organization"].clone(), fields["sweep"].clone())
            })
            .collect();
        assert_eq!(
            discoveries,
            orgs.iter()
                .map(|org| (serde_json::json!(org), serde_json::json!(sweep)))
                .collect::<Vec<_>>()
        );
        assert_eq!(
            events
                .iter()
                .filter(|entry| entry["fields"]["event"] == "receipt_discovery_sweep")
                .count(),
            usize::from(sweep > 1)
        );
    }
}

#[fukulow_test::test]
async fn purge_visit_measurement_reports_every_organization_result(pool: PgPool) {
    let orgs = organizations(&pool, 20).await;
    for &org in &orgs[..4] {
        seed(&pool, org, 1, 0).await;
    }
    let app = crate::test_app_pool(pool.clone()).await;
    let output = crate::observability::tests::Capture::default();
    let mut purge = Purge::default();
    assert_eq!(
        tick(&mut purge, &app)
            .with_subscriber(output.receipt_purge_subscriber())
            .await,
        ReclaimOutcome::Complete
    );
    let visits: Vec<_> = output
        .events()
        .into_iter()
        .filter(|entry| entry["fields"]["event"] == "receipt_purge_visit")
        .map(|entry| entry["fields"].clone())
        .collect();
    assert_eq!(visits.len(), 24);
    for (index, org) in orgs.iter().enumerate() {
        assert_eq!(
            visits[index],
            serde_json::json!({
                "event": "receipt_purge_visit", "organization": org, "sweep": 1,
                "sequence": index + 1, "phase": "discovery",
                "outcome": if index < 4 { "pending" } else { "success" }
            })
        );
        if index < 4 {
            assert_eq!(
                visits[20 + index],
                serde_json::json!({
                    "event": "receipt_purge_visit", "organization": org, "sweep": 1,
                    "sequence": 21 + index, "phase": "reclaim", "outcome": "success"
                })
            );
            assert_eq!(remaining(&pool, *org).await, 0);
        }
    }

    sqlx::query("REVOKE SELECT ON operation_receipts FROM fukulow_sqlx_test_app")
        .execute(&pool)
        .await
        .unwrap();
    let output = crate::observability::tests::Capture::default();
    tick(&mut purge, &app)
        .with_subscriber(output.receipt_purge_subscriber())
        .await;
    let events = output.events();
    assert_eq!(
        events[0]["fields"],
        serde_json::json!({
            "event": "receipt_purge_visit", "organization": orgs[0], "sweep": 2,
            "sequence": 25, "phase": "discovery", "outcome": "failed"
        })
    );
}

fn assert_discovery_warning(output: &crate::observability::tests::Capture, reason: &str) {
    let events = output.events();
    assert_eq!(events.len(), 1, "{}", output.text());
    assert_eq!(events[0]["level"], "WARN");
    assert_eq!(
        events[0]["fields"],
        serde_json::json!({
            "event": "database_failure",
            "operation": "operation_receipts_discovery",
            "reason": reason,
        })
    );
}

#[fukulow_test::test]
async fn discovery_logs_timeout(pool: PgPool) {
    let org = organizations(&pool, 1).await[0];
    seed(&pool, org, 1, 0).await;
    let app = crate::test_app_pool(pool.clone()).await;
    // A table lock can block planning before the context CTE arms the timer.
    sqlx::query(
        "ALTER POLICY org_isolation ON operation_receipts
         USING (organization_id = NULLIF(current_setting('fukulow.organization_id', true), '')::uuid
                AND (SELECT pg_advisory_xact_lock(1278)) IS NOT NULL)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let mut lock = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(1278)")
        .execute(&mut *lock)
        .await
        .unwrap();

    let error = tokio::time::timeout(Duration::from_secs(5), receipts::has_expired(&app, org))
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("25P04")
    );

    // Exercise the scheduler deadline and the database transaction timeout.
    for budget in [Duration::ZERO, Duration::from_secs(30)] {
        let output = crate::observability::tests::Capture::default();
        assert_eq!(
            Purge::default()
                .tick(&app, budget, Duration::from_secs(60))
                .with_subscriber(output.subscriber())
                .await,
            ReclaimOutcome::Complete
        );
        assert_discovery_warning(&output, "timeout");
    }
    lock.rollback().await.unwrap();
    assert!(receipts::has_expired(&app, org).await.unwrap());
}

#[fukulow_test::test]
async fn discovery_logs_db_error(pool: PgPool) {
    organizations(&pool, 1).await;
    let app = crate::test_app_pool(pool.clone()).await;
    sqlx::query("REVOKE SELECT ON operation_receipts FROM fukulow_sqlx_test_app")
        .execute(&pool)
        .await
        .unwrap();

    let output = crate::observability::tests::Capture::default();
    assert_eq!(
        tick(&mut Purge::default(), &app)
            .with_subscriber(output.subscriber())
            .await,
        ReclaimOutcome::Complete
    );
    assert_discovery_warning(&output, "error");
}

#[fukulow_test::test]
async fn probe_scope_clears_on_reuse(pool: PgPool) {
    let orgs = organizations(&pool, 3).await;
    let (local, foreign, fresh) = (orgs[0], orgs[1], orgs[2]);
    seed(&pool, local, 1, 1).await;
    seed(&pool, foreign, 1, 0).await;
    seed(&pool, fresh, 0, 1).await;
    let app = crate::test_app_pool(pool.clone()).await;
    // #314: each plan mode on one reused backend, past the generic-plan switch.
    for mode in ["force_custom_plan", "force_generic_plan"] {
        let single = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .after_connect(move |connection, _| {
                Box::pin(async move {
                    sqlx::query(&format!("SET plan_cache_mode={mode}"))
                        .execute(connection)
                        .await
                        .map(|_| ())
                })
            })
            .connect_with(app.connect_options().as_ref().clone())
            .await
            .unwrap();
        let clean = async || -> (i32, Option<String>, String, String, i64) {
            sqlx::query_as("SELECT pg_backend_pid(), NULLIF(current_setting('fukulow.organization_id', true), ''), current_setting('transaction_timeout'), current_setting('plan_cache_mode'), (SELECT count(*) FROM operation_receipts)")
                .fetch_one(&single).await.unwrap()
        };
        let before = clean().await;
        assert!(before.1.is_none(), "{mode}");
        assert_eq!(before.3, mode);
        assert_eq!(before.4, 0, "{mode}: unset scope denies");
        for org in [foreign, local, fresh].into_iter().cycle().take(12) {
            assert_eq!(
                receipts::has_expired(&single, org).await.unwrap(),
                org != fresh,
                "{mode}: {org}"
            );
            assert_eq!(
                clean().await,
                before,
                "{mode}: same backend with no leftover scope or deadline"
            );
        }
        single.close().await;
    }
    sqlx::query("ALTER POLICY org_isolation ON operation_receipts USING (false)")
        .execute(&pool)
        .await
        .unwrap();
    for mode in ["force_custom_plan", "force_generic_plan"] {
        let single = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect_with(app.connect_options().as_ref().clone())
            .await
            .unwrap();
        sqlx::query(&format!("SET plan_cache_mode={mode}"))
            .execute(&single)
            .await
            .unwrap();
        for _ in 0..6 {
            assert!(
                !receipts::has_expired(&single, foreign).await.unwrap(),
                "{mode}: policy denial"
            );
        }
        single.close().await;
    }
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
    let (first, later, beyond_limit) = (orgs[0], orgs[32], orgs[33]);
    for org in [first, later, beyond_limit] {
        seed(&pool, org, 1, 0).await;
    }
    let app = crate::test_app_pool(pool.clone()).await;
    // Arm a database timeout only when the probe reaches the held lock during execution.
    sqlx::raw_sql(&format!(
        "CREATE FUNCTION block_receipt_probe() RETURNS boolean LANGUAGE plpgsql AS $$
         BEGIN
             IF NOT pg_try_advisory_xact_lock(1278) THEN
                 SET LOCAL transaction_timeout = {};
                 PERFORM pg_advisory_xact_lock(1278);
             END IF;
             RETURN true;
         END $$;
         ALTER POLICY org_isolation ON operation_receipts
         USING (organization_id = NULLIF(current_setting('fukulow.organization_id', true), '')::uuid
                AND (SELECT block_receipt_probe()));",
        receipts::PURGE_TX_TIMEOUT_MS
    ))
    .execute(&pool)
    .await
    .unwrap();
    let mut lock = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(1278)")
        .execute(&mut *lock)
        .await
        .unwrap();

    let mut purge = Purge::without_transaction_timeout();
    let output = crate::observability::tests::Capture::default();
    assert_eq!(
        tick(&mut purge, &app)
            .with_subscriber(output.receipt_purge_subscriber())
            .await,
        ReclaimOutcome::Complete
    );
    assert_eq!(
        output.events()[0]["fields"],
        serde_json::json!({
            "event": "receipt_purge_visit", "organization": first, "sweep": 1,
            "sequence": 1, "phase": "discovery", "outcome": "timed-out"
        })
    );
    lock.rollback().await.unwrap();
    assert_eq!(remaining(&pool, later).await, 1);

    tick(&mut purge, &app).await;
    assert_eq!(remaining(&pool, first).await, 1);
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
    let lock = block_receipt_delete(&pool, blocked, Some(receipts::PURGE_TX_TIMEOUT_MS)).await;

    // Only the DELETE waiting on the test lock should have a transaction deadline.
    let mut purge = Purge::without_transaction_timeout();
    assert_eq!(
        tick(&mut purge, &app).await,
        ReclaimOutcome::BatchTimedOut {
            organization: blocked,
            committed_batches: 0,
        }
    );
    assert_eq!(remaining(&pool, queued).await, 1);
    assert!(purge.is_queued(queued));

    assert_eq!(
        tick(&mut purge, &app).await,
        ReclaimOutcome::BatchTimedOut {
            organization: blocked,
            committed_batches: 1,
        }
    );
    assert_eq!(remaining(&pool, blocked).await, 1);
    assert!(purge.is_queued(blocked));
    assert_eq!(remaining(&pool, queued).await, 0);

    lock.rollback().await.unwrap();
    assert_eq!(tick(&mut purge, &app).await, ReclaimOutcome::Complete);
    assert_eq!(remaining(&pool, later).await, 0);
    assert_eq!(remaining(&pool, blocked).await, 0);
}

#[fukulow_test::test]
async fn purge_uses_production_batch_timeout(pool: PgPool) {
    let blocked = organizations(&pool, 1).await[0];
    seed(&pool, blocked, 1, 0).await;
    let app = crate::test_app_pool(pool.clone()).await;
    let lock = block_receipt_delete(&pool, blocked, None).await;

    let error = tokio::time::timeout(Duration::from_secs(5), receipts::purge(&app, blocked))
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("25P04")
    );
    assert_eq!(remaining(&pool, blocked).await, 1);
    lock.rollback().await.unwrap();
}

/// With `arm_timeout`, the trigger arms a real database timeout only when the DELETE meets
/// the held lock; without it, the production transaction timeout must end the wait.
async fn block_receipt_delete(
    pool: &PgPool,
    blocked: Uuid,
    arm_timeout: Option<u32>,
) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let arm = arm_timeout
        .map(|timeout_ms| format!("SET LOCAL transaction_timeout = {timeout_ms};"))
        .unwrap_or_default();
    sqlx::raw_sql(&format!(
        "CREATE FUNCTION block_receipt_delete() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             IF NOT pg_try_advisory_xact_lock(883) THEN
                 {arm}
                 PERFORM pg_advisory_xact_lock(883);
             END IF;
             RETURN OLD;
         END $$;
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
    let lock = block_receipt_delete(&pool, blocked, Some(receipts::PURGE_TX_TIMEOUT_MS)).await;
    let output = crate::observability::tests::Capture::default();
    let mut purge = Purge::without_transaction_timeout();
    assert_eq!(
        tick(&mut purge, &app)
            .with_subscriber(output.receipt_purge_subscriber())
            .await,
        ReclaimOutcome::BatchTimedOut {
            organization: blocked,
            committed_batches: 1,
        }
    );
    let events = output.events();
    let timed_out = events
        .iter()
        .find(|event| event["fields"]["outcome"] == "timed-out");
    assert_eq!(
        timed_out.unwrap()["fields"],
        serde_json::json!({
            "event": "receipt_purge_visit", "organization": blocked, "sweep": 1,
            "sequence": 34, "phase": "reclaim", "outcome": "timed-out"
        })
    );
    let warning = events.last().unwrap();
    assert_eq!(warning["fields"]["event"], "receipt_purge_batch_timeout");
    assert_eq!(warning["fields"]["committed_batches"], 1);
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

    // This test checks scope and expiry. Separate tests exercise the database deadline.
    assert!(
        !receipts::has_expired_with_timeout(&app, local, 0)
            .await
            .unwrap()
    );
    assert_eq!(
        receipts::purge_with_timeout(&app, local, 0).await.unwrap(),
        0
    );
    assert_eq!(remaining(&pool, local).await, 1);
    assert_eq!(remaining(&pool, foreign).await, 1);
    assert!(
        receipts::has_expired_with_timeout(&app, foreign, 0)
            .await
            .unwrap()
    );
    assert_eq!(
        receipts::purge_with_timeout(&app, foreign, 0)
            .await
            .unwrap(),
        1
    );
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
    assert!(
        output
            .events()
            .iter()
            .all(|event| event["fields"]["event"] == "receipt_purge_visit"),
        "{}",
        output.text()
    );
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
    let events: Vec<_> = output
        .events()
        .into_iter()
        .filter(|event| event["fields"]["event"] != "receipt_purge_visit")
        .collect();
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
