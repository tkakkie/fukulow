mod groups;

use super::{send_pools::start_send, *};
use crate::test_support::eventually;
use std::time::Duration;

const WAIT: Duration = Duration::from_secs(5);

#[fukulow_test::test]
async fn fifo_orders_writers(pool: PgPool) {
    let pool = crate::test_support::with_connection_budget(&pool, 20);
    let (_, org, sender, hot, token) = fixture(&pool).await;
    let cold = Uuid::new_v4();
    channel(&pool, org, cold, sender, false).await;
    let mut state = AppState::for_test(pool.clone()).await;
    state.message_delivery.enable_send_fifo();
    let delivery = state.message_delivery.clone();
    let app = crate::app(
        state,
        crate::ServeOptions {
            delete_writes: true,
            reaction_writes: true,
            ..Default::default()
        },
    );
    let root = sent(&app, &token, hot, input(Uuid::new_v4(), "Move this chain")).await;
    let edit = sent(&app, &token, hot, input(Uuid::new_v4(), "Edit this")).await;
    let delete = sent(&app, &token, hot, input(Uuid::new_v4(), "Delete this")).await;
    let first_key = Uuid::new_v4();
    let gate = commit::pause_commit(first_key);
    let first = start_send(&app, &token, hot, input(first_key, "Hold the writer"));
    gate.entered().await;

    let root_id = message_id(&root);
    let edit_id = message_id(&edit);
    let delete_id = message_id(&delete);
    let reply =
        || json!({"client_message_id": Uuid::new_v4(), "body": "Reply", "reply_to": root_id});
    let writes = [
        (
            "messages".into(),
            reply(),
            StatusCode::CREATED,
            "created_seq",
        ),
        (
            format!("messages/{root_id}/move"),
            json!({"operation_id": Uuid::new_v4(), "expected_version": 5, "topic_name": "Moved"}),
            StatusCode::OK,
            "move_seq",
        ),
        (
            "messages".into(),
            reply(),
            StatusCode::CREATED,
            "created_seq",
        ),
        (
            format!("messages/{edit_id}/reactions"),
            json!({"operation_id": Uuid::new_v4(), "member_id": sender, "emoji": "👍", "present": true}),
            StatusCode::OK,
            "operation_event_seq",
        ),
        (
            format!("messages/{edit_id}/edit"),
            json!({"operation_id": Uuid::new_v4(), "expected_version": 2, "body": "Edited"}),
            StatusCode::OK,
            "outcome_version",
        ),
        (
            format!("messages/{delete_id}/delete"),
            json!({"operation_id": Uuid::new_v4(), "expected_version": 3}),
            StatusCode::OK,
            "outcome_version",
        ),
    ];
    let mut queued = Vec::new();
    for (path, payload, status, seq_field) in writes {
        let app = app.clone();
        let token = token.clone();
        let task = tokio::spawn(async move {
            request(
                &app,
                "POST",
                &format!("/api/v1/channels/{hot}/{path}"),
                &token,
                payload,
            )
            .await
        });
        queued.push((task, status, seq_field));
        // FIFO depth confirms each handoff before starting the next HTTP writer.
        eventually(WAIT, || delivery.fifo_depth() == queued.len()).await;
    }
    let cold_send = sent(&app, &token, cold, input(Uuid::new_v4(), "Cold Channel")).await;
    assert_eq!(cold_send["created_seq"], 1);
    assert_eq!(delivery.fifo_depth(), queued.len());
    gate.release();
    assert_eq!(first.await.unwrap().status(), StatusCode::CREATED);

    let mut destination = Value::Null;
    for (index, (task, expected, seq_field)) in queued.into_iter().enumerate() {
        let response = task.await.unwrap();
        let status = response.status();
        let payload = body(response).await;
        assert_eq!(status, expected, "{payload}");
        assert_eq!(payload[seq_field], 5 + index);
        if index == 1 {
            destination = payload["destination_topic_id"].clone();
            assert!(destination.is_string(), "{payload}");
        } else if index == 2 {
            assert_eq!(payload["topic_id"], destination);
        }
    }
    delivery.drained().await;
    assert_eq!(delivery.fifo_depth(), 0);
    assert_eq!(delivery.admission().queued_sends(), 0);
}

#[fukulow_test::test]
async fn fifo_refuses_full_queues_and_promptly_expires_queued_http(pool: PgPool) {
    use super::super::admission::{GLOBAL_QUEUE_CAP, SEND_ADMISSION_WAIT};

    let (_, org, sender, hot, token) = fixture(&pool).await;
    let cold = Uuid::new_v4();
    channel(&pool, org, cold, sender, false).await;
    let mut state = AppState::for_test(pool.clone()).await;
    state.message_delivery.enable_send_fifo();
    let delivery = &state.message_delivery;
    let admission = delivery.admission();
    let app = crate::app(state.clone(), Default::default());
    let mut head = admission.reserve_send(org, hot).unwrap();
    let work = delivery.handoff_writer(&mut head);
    let permit = head.acquire().await.unwrap();
    let mut reservations = Vec::new();
    for (cap, target) in [(CHANNEL_QUEUE_CAP, hot), (GLOBAL_QUEUE_CAP, cold)] {
        while reservations.len() < cap {
            let key = if reservations.len() < CHANNEL_QUEUE_CAP {
                hot
            } else {
                Uuid::new_v4()
            };
            let mut waiter = admission.reserve_send(org, key).unwrap();
            let work = delivery.handoff_writer(&mut waiter);
            reservations.push((waiter, work));
        }
        assert_eq!(delivery.fifo_depth(), cap);
        assert_refusal(send(&app, &token, target, input(Uuid::new_v4(), "Full")).await).await;
    }
    drop(reservations);
    assert_eq!(delivery.fifo_depth(), 0);

    let value = input(Uuid::new_v4(), "Expires behind the active writer");
    let queued = start_send(&app, &token, hot, value.clone());
    eventually(WAIT, || delivery.fifo_depth() == 1).await;
    tokio::time::pause();
    tokio::time::advance(SEND_ADMISSION_WAIT).await;
    assert_refusal(queued.await.unwrap()).await;
    tokio::time::resume();
    assert_eq!(delivery.fifo_depth(), 0);
    assert_eq!(admission.queued_sends(), 0);
    drop((permit, work));
    assert_eq!(sent(&app, &token, hot, value).await["created_seq"], 1);
    delivery.drained().await;
}

async fn assert_refusal(response: axum::response::Response) {
    assert_admission_unavailable(&response);
    assert_eq!(
        body(response).await,
        json!({"error": "send admission unavailable"})
    );
}

#[fukulow_test::test]
async fn fifo_shutdown_drains_disconnected_queued_writes_before_closing_pools(pool: PgPool) {
    let (_, org, sender, channel, token) = fixture(&pool).await;
    let mut state = AppState::for_test(pool.clone()).await;
    state.message_delivery.enable_send_fifo();
    let pools = crate::test_support::app_pools(state.pool.clone());
    let delivery = &state.message_delivery;
    let limiter = delivery.send_limiter.enforce();
    let app = crate::app(state.clone(), Default::default());
    let first_key = Uuid::new_v4();
    let first_gate = commit::pause_commit(first_key);
    let first = start_send(&app, &token, channel, input(first_key, "Active"));
    first_gate.entered().await;

    let queued_key = Uuid::new_v4();
    let queued_gate = commit::pause_commit(queued_key);
    let queued_input = input(queued_key, "Queued");
    let queued = start_send(&app, &token, channel, queued_input.clone());
    eventually(WAIT, || delivery.fifo_depth() == 1).await;
    let duplicate = start_send(&app, &token, channel, queued_input);
    eventually(WAIT, || limiter.waiters((org, sender, queued_key)) == 1).await;
    for task in [queued, duplicate, first] {
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
    }
    assert_eq!(delivery.fifo_depth(), 1);
    assert_eq!(delivery.admission().queued_sends(), 1);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (stop, signal) = tokio::sync::oneshot::channel();
    let mut drain_polls = delivery.work.drain_polls.subscribe();
    let serving = tokio::spawn(crate::serve(
        listener,
        state.clone(),
        Default::default(),
        async { signal.await.unwrap() },
        WAIT,
    ));
    stop.send(()).unwrap();
    tokio::time::timeout(WAIT, drain_polls.wait_for(|polls| *polls > 0))
        .await
        .unwrap()
        .unwrap();
    assert!(!pools.send_admitted.is_closed());
    first_gate.release();
    queued_gate.entered().await;
    assert!(!pools.general.is_closed());
    assert!(!pools.send_preflight.is_closed());
    assert!(!pools.send_admitted.is_closed());
    queued_gate.release();
    assert!(serving.await.unwrap().unwrap());
    assert!(pools.general.is_closed());
    assert!(pools.send_preflight.is_closed());
    assert!(pools.send_admitted.is_closed());
    assert_eq!(limiter.pending(), 0);
    assert_eq!(delivery.admission().queued_sends(), 0);
    for (key, seq) in [(first_key, 1), (queued_key, 2)] {
        let stored = existing(&pool, org, sender, key).await.unwrap().unwrap();
        assert_eq!(stored.created_seq, seq);
    }
}
