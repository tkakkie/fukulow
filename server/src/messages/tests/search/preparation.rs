use super::*;
use crate::{
    messages::{
        admission::BEFORE_SEND_WAITER_RELEASE,
        limiter::BURST,
        send::preparation::pause_preparation,
        tests::authors::{grant, revoke},
    },
    test_support::eventually,
};
use futures_util::FutureExt;
use std::time::Duration;
use tokio::{net::TcpListener, sync::oneshot, time};

async fn assert_no_send(f: &Fixture, key: Uuid) {
    assert!(
        crate::messages::send::existing(&f.pools.admin, f.org, f.author, key)
            .await
            .unwrap()
            .is_none()
    );
    assert!(ids(&page(f, &f.token, "expiredneedle", None, None).await).is_empty());
}

#[fukulow_test::test]
async fn search_preparation_holds_only_its_send_lane(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let delivery = &f.state.message_delivery;
    let admission = delivery.admission();
    let available = admission.available_permits();
    let key = Uuid::new_v4();
    let pause = pause_preparation(key);
    let pending = spawn_send(&f, f.public, input(key, "Ｆｕｋｕｌｏｗ"));
    pause.entered().await;
    assert_eq!(admission.available_permits(), available);
    assert_eq!(admission.queued_sends(), 1);
    let mut probe = f.pools.admin.begin().await.unwrap();
    let lock_available: bool = sqlx::query_scalar(
        "SELECT pg_try_advisory_xact_lock(hashtextextended($1::uuid::text || '/' || $2::uuid::text, 135))",
    )
    .bind(f.org)
    .bind(f.public)
    .fetch_one(&mut *probe)
    .await
    .unwrap();
    assert!(lock_available);
    probe.rollback().await.unwrap();
    eventually(Duration::from_secs(5), || {
        f.pools.app.num_idle() == f.pools.app.size() as usize
    })
    .await;
    // Watermark admission and pool checkout work even in the same Channel lane.
    assert_eq!(
        list(&f.app, &f.token, f.public, "").await["messages"],
        json!([])
    );
    pause.release();
    assert_eq!(pending.await.unwrap().status(), StatusCode::CREATED);
    assert_eq!(admission.queued_sends(), 0);
}

#[fukulow_test::test]
async fn search_preparation_rechecks_sender_grant_after_revocation(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let private = f.channel(true).await;
    let key = Uuid::new_v4();
    let value = input(key, "expiredneedle");
    let pause = pause_preparation(key);
    let pending = spawn_send(&f, private, value.clone());
    pause.entered().await;
    revoke(&f.pools.admin, f.org, private, f.author).await;
    pause.release();
    assert_error(pending.await.unwrap(), StatusCode::NOT_FOUND).await;
    assert_no_send(&f, key).await;
    grant(&f.pools.admin, f.org, private, f.author).await;
    let message = sent(&f.app, &f.token, private, value).await;
    assert_eq!(message["created_seq"], 1);
    assert_eq!(
        ids(&page(&f, &f.token, "expiredneedle", Some(private), None).await),
        [id(&message)]
    );
}

#[fukulow_test::test]
async fn search_preparation_rechecks_history_generation_after_rotation(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let key = Uuid::new_v4();
    let value = input(key, "expiredneedle");
    let before =
        crate::auth::organizations::generation(&mut f.pools.admin.acquire().await.unwrap(), f.org)
            .await
            .unwrap();
    let mut stale = value.clone();
    stale["history_generation"] = json!(before);
    let pause = pause_preparation(key);
    let pending = spawn_send(&f, f.public, stale);
    pause.entered().await;
    assert_eq!(
        crate::auth::history::rotate(&f.pools.admin, Some(f.org))
            .await
            .unwrap(),
        1
    );
    pause.release();
    let response = pending.await.unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert_eq!(
        body(response).await,
        json!({"error":"history_generation_changed"})
    );
    assert_no_send(&f, key).await;
    let message = sent(&f.app, &f.token, f.public, value).await;
    assert_ne!(message["history_generation"], json!(before));
    assert_eq!(message["created_seq"], 1);
}

#[fukulow_test::test]
async fn search_preparation_expiry_is_retryable_without_free_credit_or_late_write(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let delivery = &f.state.message_delivery;
    delivery.send_limiter.enforce();
    for _ in 0..BURST - 1 {
        f.post(f.public, "other").await;
    }
    let key = Uuid::new_v4();
    let value = input(key, "expiredneedle");
    let pause = pause_preparation(key);
    let pending = spawn_send(&f, f.public, value.clone());
    pause.entered().await;
    expire_preparation().await;
    let pending = time::timeout(Duration::from_secs(5), pending)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(pending.status(), StatusCode::SERVICE_UNAVAILABLE);
    let retry_after: u32 = pending.headers()[header::RETRY_AFTER]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!((1..=5).contains(&retry_after));
    assert_eq!(
        body(pending).await,
        json!({"error":"send admission unavailable"})
    );
    assert_eq!(delivery.admission().queued_sends(), 1);
    assert_no_send(&f, key).await;

    pause.release();
    time::timeout(Duration::from_secs(5), delivery.drained())
        .await
        .unwrap();
    assert_no_send(&f, key).await;
    assert_eq!(delivery.admission().queued_sends(), 0);
    let throttled = send(&f.app, &f.token, f.public, value.clone()).await;
    assert_eq!(throttled.status(), StatusCode::TOO_MANY_REQUESTS);
    delivery.send_limiter.advance(Duration::from_secs(1));
    let message = sent(&f.app, &f.token, f.public, value.clone()).await;
    assert_eq!(message["created_seq"], BURST);
    assert_eq!(sent(&f.app, &f.token, f.public, value).await, message);
}

#[fukulow_test::test]
async fn shutdown_drains_expired_search_preparation_before_closing_pool(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let key = Uuid::new_v4();
    let pause = pause_preparation(key);
    let pending = spawn_send(&f, f.public, input(key, "expiredneedle"));
    pause.entered().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let delivery = &f.state.message_delivery;
    let mut drain_polls = delivery.work.drain_polls.subscribe();
    let (signal, received) = oneshot::channel();
    let serving = tokio::spawn(crate::serve(
        listener,
        f.state.clone(),
        Default::default(),
        async { received.await.unwrap() },
        crate::DRAIN_TIMEOUT,
    ));
    signal.send(()).unwrap();
    time::timeout(Duration::from_secs(5), f.state.shutdown.cancelled())
        .await
        .unwrap();
    expire_preparation().await;
    let response = time::timeout(Duration::from_secs(5), pending)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    // The HTTP reply proves the outer send has settled. The only remaining
    // drain work is the blocking job held at the gate.
    time::timeout(Duration::from_secs(5), delivery.work.wait_for_count(1))
        .await
        .unwrap();
    time::timeout(
        Duration::from_secs(5),
        drain_polls.wait_for(|count| *count > 0),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(delivery.admission().queued_sends(), 1);
    assert!(!f.pools.app.is_closed());
    assert!(!serving.is_finished());

    let waiter = BEFORE_SEND_WAITER_RELEASE.register((f.org, f.public));
    pause.release();
    waiter.entered().await;
    let drained_early = delivery.drained().now_or_never().is_some();
    waiter.release();
    assert!(
        !drained_early,
        "shutdown drain completed before slot release"
    );

    assert!(
        time::timeout(Duration::from_secs(5), serving)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
    );
    assert!(f.pools.app.is_closed());
    assert_eq!(delivery.admission().queued_sends(), 0);
    assert!(
        crate::messages::send::existing(&f.pools.admin, f.org, f.author, key)
            .await
            .unwrap()
            .is_none()
    );
}

async fn expire_preparation() {
    time::pause();
    time::advance(Duration::from_secs(30)).await;
    time::resume();
}
