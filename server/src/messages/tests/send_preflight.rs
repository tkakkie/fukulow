use super::{
    send_pools::{
        assert_no_send, assert_preflight_unavailable, hold_all, short_preflight, start_send,
    },
    *,
};
use crate::test_support::{Blocked, Count, Gates, eventually, wait_blocked};
use std::time::Duration;

const WAIT: Duration = Duration::from_secs(5);
static BEFORE_CHECKOUT: Gates<Uuid> = Gates::new();
static AFTER_WAIT: Gates<Uuid> = Gates::new();
static AFTER_ROLLBACK: Gates<Uuid> = Gates::new();

pub(in crate::messages) async fn before_checkout(key: Uuid) {
    BEFORE_CHECKOUT.pause(key).await;
}

pub(in crate::messages) async fn after_wait(key: Uuid) {
    AFTER_WAIT.pause(key).await;
}

pub(in crate::messages) async fn after_rollback(key: Uuid) {
    AFTER_ROLLBACK.pause(key).await;
}

#[fukulow_test::test]
async fn fresh_and_topic_sends_use_one_consolidated_preflight_checkout(pool: PgPool) {
    let (_, _, _, channel, token) = fixture(&pool).await;
    let app = router(&pool).await;
    for (seq, topic) in [(1, None), (2, Some("Topic"))] {
        let mut value = input(Uuid::new_v4(), "Two preflight acquisitions");
        value["topic_name"] = json!(topic);
        let (response, counts) =
            crate::database::test_acquisitions_by_pool(send(&app, &token, channel, value)).await;
        assert_eq!(response.status(), StatusCode::CREATED);
        assert_eq!(body(response).await["created_seq"], seq);
        // General, send preflight, send admitted. Detached publication is outside this scope.
        assert_eq!(counts, [0, 2, 1]);
    }
}

#[fukulow_test::test]
async fn consolidated_preflight_timeout_precedes_charge_and_admission(pool: PgPool) {
    let (_, org, _, channel, token) = fixture(&pool).await;
    let state = short_preflight(&pool).await;
    let app = crate::app(state.clone(), Default::default());
    let key = Uuid::new_v4();
    let value = input(key, "Retry after preflight timeout");
    let gate = BEFORE_CHECKOUT.register(key);
    let task = start_send(&app, &token, channel, value.clone());
    gate.entered().await;
    let held = hold_all(&state.send_preflight_pool).await;
    gate.release();
    assert_preflight_unavailable(task.await.unwrap()).await;
    assert_no_send(&pool, &state, org).await;
    drop(held);
    assert_eq!(sent(&app, &token, channel, value).await["created_seq"], 1);
    state.message_delivery.drained().await;
    state.send_preflight_pool.close().await;
}

#[fukulow_test::test]
async fn cancelling_consolidated_preflight_releases_the_key_and_discards_the_checkout(
    pool: PgPool,
) {
    cancel_during_preflight(pool, false).await;
}

#[fukulow_test::test]
async fn fifo_cancellation_before_handoff_releases_preflight_and_leadership(pool: PgPool) {
    cancel_during_preflight(pool, true).await;
}

async fn cancel_during_preflight(pool: PgPool, fifo: bool) {
    let (_, org, sender, channel, token) = fixture(&pool).await;
    let mut state = AppState::for_test(pool.clone()).await;
    if fifo {
        state.message_delivery.enable_send_fifo();
    }
    let limiter = state.message_delivery.send_limiter.enforce();
    let app = crate::app(state.clone(), Default::default());
    let preflight = &state.send_preflight_pool;
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(preflight)
        .await
        .unwrap();
    let mut lock = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE messages IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();

    let key = Uuid::new_v4();
    let value = input(key, "Retry a cancelled preflight");
    let task = start_send(&app, &token, channel, value.clone());
    wait_blocked(
        &pool,
        Blocked::PidLockQuery(pid, "%send_digest = fukulow_send_digest%"),
        Count::Exactly(1),
        WAIT,
    )
    .await;
    assert_eq!(limiter.pending(), 1);
    assert_eq!(limiter.waiters((org, sender, key)), 0);
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert_eq!(preflight.size(), 0);
    lock.rollback().await.unwrap();
    assert_no_send(&pool, &state, org).await;
    assert_eq!(sent(&app, &token, channel, value).await["created_seq"], 1);
    state.message_delivery.drained().await;
}

#[fukulow_test::test]
async fn settled_wait_lookup_timeout_keeps_500_and_canonical_retry(pool: PgPool) {
    let (_, org, sender, channel, token) = fixture(&pool).await;
    let state = short_preflight(&pool).await;
    let app = crate::app(state.clone(), Default::default());
    let key = Uuid::new_v4();
    let value = input(key, "Committed before the waiter lookup");
    let commit = commit::pause_commit(key);
    let leader = start_send(&app, &token, channel, value.clone());
    commit.entered().await;
    let waiter = start_send(&app, &token, channel, value.clone());
    eventually(WAIT, || {
        state
            .message_delivery
            .send_limiter
            .waiters((org, sender, key))
            == 1
    })
    .await;
    let held = hold_all(&state.send_preflight_pool).await;
    commit.release();
    let committed = leader.await.unwrap();
    assert_eq!(committed.status(), StatusCode::CREATED);
    let canonical = body(committed).await;
    assert_eq!(canonical["created_seq"], 1);
    assert_internal(waiter.await.unwrap()).await;
    drop(held);
    assert_eq!(sent(&app, &token, channel, value).await, canonical);
    assert_eq!(
        list(&app, &token, channel, "").await["messages"],
        json!([canonical])
    );
    state.message_delivery.drained().await;
    state.send_preflight_pool.close().await;
}

#[fukulow_test::test]
async fn rollback_lookup_timeout_keeps_one_free_retry_without_refund(pool: PgPool) {
    let (_, _, _, channel, token) = fixture(&pool).await;
    let state = short_preflight(&pool).await;
    let app = crate::app(state.clone(), Default::default());
    let key = Uuid::new_v4();
    let value = input(key, "Retry the unknown outcome");
    // Consume all but one token without creating Messages or advancing the sequence.
    for _ in 1..limiter::BURST {
        let mut missing_parent = input(Uuid::new_v4(), "Missing parent");
        missing_parent["reply_to"] = json!(Uuid::new_v4());
        assert_eq!(
            send(&app, &token, channel, missing_parent).await.status(),
            StatusCode::NOT_FOUND
        );
    }
    // Inject the no-row result of a losing INSERT so persistence rolls back
    // and enters the canonical lookup, without leaving a committed winner.
    sqlx::raw_sql(
        "CREATE FUNCTION skip_test_message() RETURNS trigger LANGUAGE plpgsql AS
           $$ BEGIN RETURN NULL; END $$;
         CREATE TRIGGER skip_test_message BEFORE INSERT ON messages
           FOR EACH ROW EXECUTE FUNCTION skip_test_message();",
    )
    .execute(&pool)
    .await
    .unwrap();
    let gate = AFTER_ROLLBACK.register(key);
    let task = start_send(&app, &token, channel, value.clone());
    gate.entered().await;
    let held = hold_all(&state.send_preflight_pool).await;
    gate.release();
    assert_internal(task.await.unwrap()).await;
    assert_eq!(
        state.message_delivery.send_limiter.pending(),
        1,
        "unknown outcome marker"
    );
    drop(held);
    assert_eq!(list(&app, &token, channel, "").await["messages"], json!([]));
    sqlx::query("DROP TRIGGER skip_test_message ON messages")
        .execute(&pool)
        .await
        .unwrap();
    let unrelated = input(Uuid::new_v4(), "No token was restored");
    assert_eq!(
        send(&app, &token, channel, unrelated.clone())
            .await
            .status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    let canonical = sent(&app, &token, channel, value.clone()).await;
    assert_eq!(canonical["created_seq"], 1);
    assert_eq!(
        state.message_delivery.send_limiter.pending(),
        0,
        "free retry consumed"
    );
    assert_eq!(sent(&app, &token, channel, value).await, canonical);
    assert_eq!(
        send(&app, &token, channel, unrelated).await.status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(
        list(&app, &token, channel, "").await["messages"],
        json!([canonical])
    );
    state.message_delivery.drained().await;
    state.send_preflight_pool.close().await;
    assert_eq!(state.message_delivery.admission().queued_sends(), 0);
}

#[fukulow_test::test]
async fn saturated_limiter_lookup_timeout_remains_internal(pool: PgPool) {
    let (_, org, sender, channel, token) = fixture(&pool).await;
    let state = short_preflight(&pool).await;
    let app = crate::app(state.clone(), Default::default());
    let key = Uuid::new_v4();
    let limiter = &state.message_delivery.send_limiter;
    let begin = |id| match limiter.begin((org, sender, id), 0).unwrap() {
        limiter::Begin::Leader(lead) => lead,
        limiter::Begin::Wait(..) => panic!("expected new leader"),
    };
    let lead = begin(key);
    let gate = AFTER_WAIT.register(key);
    let value = input(key, "Re-enter after an uncharged leader drops");
    let task = start_send(&app, &token, channel, value.clone());
    eventually(WAIT, || limiter.waiters((org, sender, key)) == 1).await;
    drop(lead);
    gate.entered().await;

    // After the waiter has dropped its checkout, fill the tracking cap.
    let leads: Vec<_> = (0..limiter::MAX_PENDING)
        .map(|_| begin(Uuid::new_v4()))
        .collect();
    let held = hold_all(&state.send_preflight_pool).await;
    gate.release();
    assert_internal(task.await.unwrap()).await;
    assert_eq!(limiter.pending(), limiter::MAX_PENDING);
    drop((held, leads));
    assert_no_send(&pool, &state, org).await;
    assert_eq!(sent(&app, &token, channel, value).await["created_seq"], 1);
    state.message_delivery.drained().await;
    state.send_preflight_pool.close().await;
}

async fn assert_internal(response: Response) {
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert!(!response.headers().contains_key(header::RETRY_AFTER));
    assert_eq!(body(response).await, json!({"error": "internal error"}));
}
