use super::*;
use crate::test_support::{Blocked, Count, TestPools, wait_blocked};

#[fukulow_test::test]
async fn ledger_failed_commit_grants_nothing(pool: PgPool) {
    sqlx::raw_sql(
        "CREATE FUNCTION refuse_charge_commit() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN RAISE EXCEPTION 'injected commit failure'; END $$;
         CREATE CONSTRAINT TRIGGER refuse_charge_commit AFTER UPDATE ON public.attachment_usage
             DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_charge_commit();",
    )
    .execute(&pool)
    .await
    .unwrap();
    let single = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_with(pool.connect_options().as_ref().clone())
        .await
        .unwrap();
    let original_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&single)
        .await
        .unwrap();
    let limits = Limits::new(10, 10, 0).unwrap();
    let Err(error) = reserve(&single, Counter::Storage, 5, limits).await else {
        panic!("commit failed but reserve returned success");
    };
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("P0001")
    );
    let (replacement_pid, spent): (i32, i64) = sqlx::query_as(
        "SELECT pg_backend_pid(), spent FROM public.attachment_usage WHERE counter = 'storage'",
    )
    .fetch_one(&single)
    .await
    .unwrap();
    single.close().await;
    assert_ne!(original_pid, replacement_pid);
    assert_eq!(spent, 0);
}

#[fukulow_test::test]
async fn ledger_serializes_reservations_and_persists_unused_blocks(pool: PgPool) {
    let pools = TestPools::new(pool).await;
    let mut lock = pools.admin.begin().await.unwrap();
    sqlx::query("SELECT spent FROM public.attachment_usage WHERE counter = 'storage' FOR UPDATE")
        .execute(&mut *lock)
        .await
        .unwrap();
    let limits = Limits::new(9, 9, 0).unwrap();
    let request = || {
        let app = pools.app.clone();
        tokio::spawn(async move { reserve(&app, Counter::Storage, 5, limits).await.unwrap() })
    };
    let first = request();
    let second = request();
    wait_blocked(
        &pools.admin,
        Blocked::LockQuery("%attachment_usage WHERE counter = $1 FOR NO KEY UPDATE%"),
        Count::Exactly(2),
        Duration::from_secs(5),
    )
    .await;
    // A different counter does not queue behind the storage row.
    assert!(
        reserve(&pools.app, Counter::ClassB, 2, limits)
            .await
            .unwrap()
            .is_some()
    );
    lock.commit().await.unwrap();
    let blocks: Vec<_> = [first.await.unwrap(), second.await.unwrap()]
        .into_iter()
        .flatten()
        .collect();
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0].units, 5);
    assert!(blocks[0].expires_at > Instant::now());

    let charged: (i64, i64) = sqlx::query_as(
        "SELECT spent, bucket_microtokens FROM public.attachment_usage WHERE counter = 'storage'",
    )
    .fetch_one(&pools.admin)
    .await
    .unwrap();
    assert_eq!(charged, (5, 4_000_000));
    assert!(
        reserve(&pools.app, Counter::Storage, 5, limits)
            .await
            .unwrap()
            .is_none()
    );
}

#[fukulow_test::test]
async fn ledger_refuses_resync_and_uses_the_database_utc_clock(pool: PgPool) {
    let mut tx = pool.begin().await.unwrap();
    // At this instant Kiritimati is already in January, while UTC is still in December.
    let fixed_clock =
        DB_CLOCK_SQL.replace("clock_timestamp()", "timestamptz '2000-12-31 12:00:00+00'");
    sqlx::query("SET LOCAL TIME ZONE 'UTC'")
        .execute(&mut *tx)
        .await
        .unwrap();
    let utc: Clock = sqlx::query_as(&fixed_clock)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SET LOCAL TIME ZONE 'Pacific/Kiritimati'")
        .execute(&mut *tx)
        .await
        .unwrap();
    let offset: Clock = sqlx::query_as(&fixed_clock)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(utc.month, 2000 * 12 + 12);
    assert_eq!(utc.now_us, offset.now_us);
    assert_eq!(utc.month, offset.month);
    assert_eq!(utc.month_start_us, offset.month_start_us);
    assert_eq!(utc.next_start_us, offset.next_start_us);
    tx.rollback().await.unwrap();

    sqlx::query(
        "UPDATE public.attachment_usage SET resync_required = true WHERE counter = 'class_a'",
    )
    .execute(&pool)
    .await
    .unwrap();
    let limits = Limits::new(10, 10, 0).unwrap();
    assert!(
        reserve(&pool, Counter::ClassA, 1, limits)
            .await
            .unwrap()
            .is_none()
    );
    let state: (i64, Option<i64>) = sqlx::query_as(
        "SELECT spent, bucket_microtokens FROM public.attachment_usage WHERE counter = 'class_a'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(state, (0, None));
    assert!(
        reserve(&pool, Counter::ClassB, 1, limits)
            .await
            .unwrap()
            .is_some()
    );
}
