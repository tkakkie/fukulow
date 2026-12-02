use super::*;
use futures_util::FutureExt;

#[test]
fn histogram_boundaries_are_inclusive_and_waits_round_up() {
    for edges in [WAIT_US, ACTIVE] {
        for &edge in edges {
            for value in [edge.saturating_sub(1), edge, edge.saturating_add(1)] {
                let histogram = Histogram::new(edges);
                histogram.record(edges, value);
                let actual = histogram.cumulative();
                let expected: Vec<_> = edges
                    .iter()
                    .map(|bound| u64::from(value <= *bound))
                    .collect();
                assert_eq!(actual, expected, "edge={edge} value={value}");
            }
        }
    }
    assert!(WAIT_US.contains(&10_000) && WAIT_US.contains(&50_000));
    assert!(ACTIVE.contains(&24) && ACTIVE.contains(&32));
    assert_eq!(wait_us(Duration::from_nanos(10_000_001)), 10_001);
    assert_eq!(wait_us(Duration::from_millis(50)), 50_000);
    assert_eq!(wait_us(Duration::MAX), u64::MAX);
}

#[fukulow_test::test]
async fn forced_timeout_cancellation_and_held_occupancy_are_counted(pool: PgPool) {
    let single = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_secs(1))
        .connect_with(pool.connect_options().as_ref().clone())
        .await
        .unwrap();
    let stats = std::sync::Arc::new(Stats::new());
    let acquire = || acquire_with(StatsHandle::Test(stats.clone()), &single);
    let held = acquire().await.unwrap();
    assert_eq!(stats.sample(&single), (1, 0));
    assert!(matches!(acquire().await, Err(sqlx::Error::PoolTimedOut)));
    assert_eq!(stats.timeout.load(Relaxed), 1);
    assert_eq!(stats.peaks.current().checkout(), 1);
    assert_eq!(stats.peaks.current().waiting(), 0);
    // Poll the acquisition before dropping it; no sleep/race needed.
    let mut pending = Box::pin(acquire());
    assert!(pending.as_mut().now_or_never().is_none());
    assert_eq!(stats.waiting.load(Relaxed), 1);
    drop(pending);
    assert_eq!(stats.cancelled.load(Relaxed), 1);
    assert_eq!(stats.waiting.load(Relaxed), 0);
    assert_eq!(stats.wait.cumulative().last(), Some(&3));
    assert_eq!(stats.peaks.cut().waiting_peak(), 1);
    assert_eq!(stats.peaks.cut().checkout_peak(), 1);
    assert_eq!(stats.peaks.current().waiting(), 0);
    drop(held);
    assert_eq!(stats.peaks.current().checkout(), 0);
    single.close().await;
    assert!(matches!(acquire().await, Err(sqlx::Error::PoolClosed)));
    assert_eq!(stats.closed.load(Relaxed), 1);
}

async fn transaction_fixture(pool: &PgPool) -> (PgPool, std::sync::Arc<Stats>) {
    sqlx::query("CREATE TABLE checkout_test (value int)")
        .execute(pool)
        .await
        .unwrap();
    let single = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_with(pool.connect_options().as_ref().clone())
        .await
        .unwrap();
    (single, std::sync::Arc::new(Stats::new()))
}

async fn write_value(tx: &mut sqlx::PgConnection, value: i32) {
    sqlx::query("INSERT INTO checkout_test VALUES ($1)")
        .bind(value)
        .execute(tx)
        .await
        .unwrap();
}

async fn assert_values(pool: &PgPool, stats: &std::sync::Arc<Stats>, expected: &[i32]) {
    let mut conn = acquire_with(StatsHandle::Test(stats.clone()), pool)
        .await
        .unwrap();
    let values: Vec<i32> = sqlx::query_scalar("SELECT value FROM checkout_test ORDER BY value")
        .fetch_all(&mut *conn)
        .await
        .unwrap();
    assert_eq!(values, expected);
}

#[fukulow_test::test]
async fn checkout_transaction_release(pool: PgPool) {
    let (single, stats) = transaction_fixture(&pool).await;
    {
        let mut conn = acquire_with(StatsHandle::Test(stats.clone()), &single)
            .await
            .unwrap();
        let mut tx = sqlx::Connection::begin(&mut *conn).await.unwrap();
        write_value(&mut tx, 1).await;
        tx.commit().await.unwrap();
    }
    assert_eq!(stats.peaks.current().checkout(), 0, "after commit");
    assert_values(&single, &stats, &[1]).await;
    single.close().await;
}

#[fukulow_test::test]
async fn checkout_transaction_release_after_rollback(pool: PgPool) {
    let (single, stats) = transaction_fixture(&pool).await;
    {
        let mut conn = acquire_with(StatsHandle::Test(stats.clone()), &single)
            .await
            .unwrap();
        let mut tx = sqlx::Connection::begin(&mut *conn).await.unwrap();
        write_value(&mut tx, 2).await;
        tx.rollback().await.unwrap();
    }
    assert_eq!(stats.peaks.current().checkout(), 0, "after rollback");
    assert_values(&single, &stats, &[]).await;
    single.close().await;
}

#[fukulow_test::test]
async fn checkout_transaction_release_after_drop(pool: PgPool) {
    let (single, stats) = transaction_fixture(&pool).await;
    {
        let mut conn = acquire_with(StatsHandle::Test(stats.clone()), &single)
            .await
            .unwrap();
        let mut tx = sqlx::Connection::begin(&mut *conn).await.unwrap();
        write_value(&mut tx, 3).await;
        drop(tx);
    }
    assert_eq!(
        stats.peaks.current().checkout(),
        0,
        "after transaction drop"
    );
    assert_values(&single, &stats, &[]).await;
    single.close().await;
}

#[fukulow_test::test]
async fn checkout_transaction_release_after_cancellation(pool: PgPool) {
    let (single, stats) = transaction_fixture(&pool).await;
    let (ready, wrote) = tokio::sync::oneshot::channel();
    let mut work = Box::pin(async {
        let mut conn = acquire_with(StatsHandle::Test(stats.clone()), &single)
            .await
            .unwrap();
        let mut tx = sqlx::Connection::begin(&mut *conn).await.unwrap();
        write_value(&mut tx, 4).await;
        ready.send(()).unwrap();
        std::future::pending::<()>().await;
    });
    tokio::select! {
        result = wrote => result.unwrap(),
        () = &mut work => unreachable!(),
    }
    assert_eq!(stats.peaks.current().checkout(), 1);
    drop(work);
    assert_eq!(
        stats.peaks.current().checkout(),
        0,
        "after body cancellation"
    );
    assert_values(&single, &stats, &[]).await;

    single.close().await;
}

#[fukulow_test::test]
async fn checkout_transaction_release_after_commit_cancellation(pool: PgPool) {
    use crate::test_support::Blocked;
    let (single, stats) = transaction_fixture(&pool).await;
    sqlx::raw_sql(
        "CREATE FUNCTION wait_for_commit() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN PERFORM pg_advisory_xact_lock(1302); RETURN NEW; END $$;
         CREATE CONSTRAINT TRIGGER hold_commit AFTER INSERT ON checkout_test
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wait_for_commit()",
    )
    .execute(&pool)
    .await
    .unwrap();
    let mut gate = pool.acquire().await.unwrap();
    sqlx::query("SELECT pg_advisory_lock(1302)")
        .execute(&mut *gate)
        .await
        .unwrap();
    let mut work = Box::pin(async {
        let mut conn = acquire_with(StatsHandle::Test(stats.clone()), &single)
            .await
            .unwrap();
        let mut tx = sqlx::Connection::begin(&mut *conn).await.unwrap();
        write_value(&mut tx, 5).await;
        tx.commit().await.unwrap();
    });
    let blocked = async {
        while Blocked::LockQuery("COMMIT").count(&pool).await == 0 {
            tokio::task::yield_now().await;
        }
    };
    tokio::select! {
        result = tokio::time::timeout(Duration::from_secs(5), blocked) => result.unwrap(),
        () = &mut work => panic!("COMMIT finished before the gate opened"),
    }
    drop(work);
    assert_eq!(
        stats.peaks.current().checkout(),
        0,
        "after COMMIT cancellation"
    );
    sqlx::query("SELECT pg_advisory_unlock(1302)")
        .execute(&mut *gate)
        .await
        .unwrap();
    single.close().await;
}

#[fukulow_test::test]
async fn checkout_detach_and_return_release_once(pool: PgPool) {
    let stats = std::sync::Arc::new(Stats::new());
    let acquire = || acquire_with(StatsHandle::Test(stats.clone()), &pool);
    drop(acquire().await.unwrap());
    assert_eq!(stats.peaks.current().checkout(), 0);
    let mut closing = acquire().await.unwrap();
    closing.close_on_drop();
    assert_eq!(stats.peaks.current().checkout(), 1);
    drop(closing);
    assert_eq!(stats.peaks.current().checkout(), 0);
    let detached = acquire().await.unwrap().detach();
    assert_eq!(stats.peaks.current().checkout(), 0);
    drop(detached);
    let returning = acquire().await.unwrap().return_to_pool();
    assert_eq!(stats.peaks.current().checkout(), 0);
    drop(returning);
    assert_eq!(stats.peaks.current().checkout(), 0);
    acquire().await.unwrap().return_to_pool().await;
    assert_eq!(stats.peaks.current().checkout(), 0);
}
