use super::*;
use crate::{
    messages::{
        admission::SEND_ADMISSION_WAIT, fifo::FORMATION_GATES, send::preparation::pause_preparation,
    },
    test_support::app_pools,
};

#[fukulow_test::test]
async fn disconnected_group_members_survive_queue_formation_prep_commit_and_shutdown(pool: PgPool) {
    let (_, org, sender, channel, token) = fixture(&pool).await;
    let mut state = AppState::for_test(pool.clone()).await;
    state.message_delivery.enable_send_fifo();
    let pools = app_pools(state.pool.clone());
    let delivery = &state.message_delivery;
    let admission = delivery.admission();
    let slots = admission.available_permits();
    let limiter = delivery.send_limiter.enforce();
    let app = crate::app(state.clone(), Default::default());
    let seed = Uuid::new_v4();
    let seed_gate = commit::pause_commit(seed);
    let seed_http = start_send(&app, &token, channel, input(seed, "seed"));
    seed_gate.entered().await;

    let keys = [Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4()];
    let formation = FORMATION_GATES.register(keys[0]);
    let preparation = pause_preparation(keys[0]);
    let committing = commit::pause_commit(keys[0]);
    let mut tasks = Vec::new();
    for (index, key) in keys.into_iter().enumerate() {
        tasks.push(start_send(&app, &token, channel, input(key, "group")));
        eventually(WAIT, || delivery.fifo_depth() == index + 1).await;
    }
    let [first, second, third]: [_; 3] = tasks.try_into().unwrap();
    let waiter = start_send(&app, &token, channel, input(keys[1], "group"));
    eventually(WAIT, || limiter.waiters((org, sender, keys[1])) == 1).await;
    for cancelled in [seed_http, second, waiter] {
        cancelled.abort();
        assert!(cancelled.await.unwrap_err().is_cancelled());
    }
    assert_eq!(admission.queued_sends(), 3);
    seed_gate.release();

    formation.entered().await;
    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());
    assert_eq!(admission.available_permits(), slots);
    eventually(WAIT, || {
        pools.send_admitted.num_idle() == pools.send_admitted.size() as usize
    })
    .await;
    formation.release();
    preparation.entered().await;
    third.abort();
    assert!(third.await.unwrap_err().is_cancelled());
    assert_eq!(admission.available_permits(), slots);
    eventually(WAIT, || {
        pools.send_admitted.num_idle() == pools.send_admitted.size() as usize
    })
    .await;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (stop, signal) = tokio::sync::oneshot::channel();
    let mut draining = delivery.work.drain_polls.subscribe();
    let serving = tokio::spawn(crate::serve(
        listener,
        state.clone(),
        Default::default(),
        async { signal.await.unwrap() },
        WAIT,
    ));
    stop.send(()).unwrap();
    tokio::time::timeout(WAIT, draining.wait_for(|polls| *polls > 0))
        .await
        .unwrap()
        .unwrap();
    assert!(!pools.send_admitted.is_closed());
    preparation.release();
    committing.entered().await;
    assert!(!pools.general.is_closed());
    assert!(!pools.send_preflight.is_closed());
    assert!(!pools.send_admitted.is_closed());
    assert_eq!(admission.queued_sends(), 0);
    committing.release();
    assert!(serving.await.unwrap().unwrap());
    assert!(
        pools.general.is_closed()
            && pools.send_preflight.is_closed()
            && pools.send_admitted.is_closed()
    );
    assert_eq!(admission.available_permits(), slots);
    assert_eq!(delivery.fifo_depth(), 0);
    assert_eq!(limiter.pending(), 0);
    for (index, key) in std::iter::once(seed).chain(keys).enumerate() {
        let message = existing(&pool, org, sender, key).await.unwrap().unwrap();
        assert_eq!(message.created_seq, index as i64 + 1);
    }
}

#[fukulow_test::test]
async fn send_group_expires_older_ticket_at_writer_grant_and_keeps_younger_ticket(pool: PgPool) {
    let (_, org, sender, hot, token) = fixture(&pool).await;
    let mut state = AppState::for_test(pool.clone()).await;
    state.message_delivery.enable_send_fifo();
    let pools = app_pools(state.pool.clone());
    let delivery = &state.message_delivery;
    let admission = delivery.admission();
    let app = crate::app(state.clone(), Default::default());

    let mut global = Vec::new();
    for _ in 0..pools.send_admitted.options().get_max_connections() {
        global.push(
            admission
                .reserve_send(org, Uuid::new_v4())
                .unwrap()
                .acquire()
                .await
                .unwrap(),
        );
    }
    let mut blocker = admission.reserve_send(org, hot).unwrap();
    let work = delivery.handoff_writer(&mut blocker);
    let turn = blocker.enter_channel().await.unwrap();

    let old = Uuid::new_v4();
    let young = Uuid::new_v4();
    let preparation = pause_preparation(old);
    let a = start_send(&app, &token, hot, input(old, "older"));
    eventually(WAIT, || delivery.fifo_depth() == 1).await;
    tokio::time::pause();
    tokio::time::advance(SEND_ADMISSION_WAIT - Duration::from_secs(10)).await;
    tokio::time::resume();
    let b = start_send(&app, &token, hot, input(young, "younger"));
    eventually(WAIT, || delivery.fifo_depth() == 2).await;
    assert_eq!(pools.send_admitted.size(), 0);
    drop((turn, work));

    preparation.entered().await;
    assert_eq!(pools.send_admitted.size(), 0);
    preparation.release();
    eventually(WAIT, || admission.test_channel_send_held(org, hot)).await;
    assert_eq!(pools.send_admitted.size(), 0);
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(10)).await;
    drop(global);
    tokio::time::resume();
    assert_refusal(a.await.unwrap()).await;
    let response = b.await.unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(body(response).await["created_seq"], 1);
    assert!(existing(&pool, org, sender, old).await.unwrap().is_none());
    delivery.drained().await;
    assert_eq!(admission.queued_sends(), 0);
    assert_eq!(delivery.fifo_depth(), 0);
}
