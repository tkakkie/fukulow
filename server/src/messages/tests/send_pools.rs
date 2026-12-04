use super::*;
use crate::test_support::{app_pools, eventually};
use sqlx::{Postgres, pool::PoolConnection};
use std::time::Duration;

mod auth;
pub(super) use auth::{assert_no_send, assert_preflight_unavailable, short_preflight};

const WAIT: Duration = Duration::from_secs(5);

pub(super) async fn hold_all(pool: &PgPool) -> Vec<PoolConnection<Postgres>> {
    let mut held = Vec::new();
    for _ in 0..pool.options().get_max_connections() {
        held.push(pool.acquire().await.unwrap());
    }
    held
}

pub(super) fn start_send(
    app: &Router,
    token: &str,
    channel: Uuid,
    value: Value,
) -> tokio::task::JoinHandle<Response> {
    let app = app.clone();
    let token = token.to_owned();
    tokio::spawn(async move { send(&app, &token, channel, value).await })
}

#[fukulow_test::test]
async fn admitted_send_commits_while_general_and_preflight_pools_are_exhausted(pool: PgPool) {
    let (_, org, _sender, channel, token) = fixture(&pool).await;
    let state = AppState::for_test(pool.clone()).await;
    let pools = app_pools(state.pool.clone());
    let app = crate::app(state.clone(), Default::default());
    let root = sent(&app, &token, channel, input(Uuid::new_v4(), "Move me")).await;
    state.message_delivery.drained().await;

    let admission = state.message_delivery.admission();
    let key = Uuid::new_v4();
    let operation_id = Uuid::new_v4();
    for (path, payload, gate, expected) in [
        (
            format!("/api/v1/channels/{channel}/messages"),
            input(key, "While pools are full"),
            commit::pause_commit(key),
            StatusCode::CREATED,
        ),
        (
            format!(
                "/api/v1/channels/{channel}/messages/{}/move",
                root["id"].as_str().unwrap()
            ),
            json!({"operation_id": operation_id, "expected_version": 1, "topic_name": "Moved"}),
            commit::pause_commit(operation_id),
            StatusCode::OK,
        ),
    ] {
        let channel_permit = admission
            .reserve_send(org, channel)
            .unwrap()
            .acquire()
            .await
            .unwrap();
        let task = tokio::spawn({
            let app = app.clone();
            let token = token.clone();
            async move { request(&app, "POST", &path, &token, payload).await }
        });
        eventually(WAIT, || admission.queued_sends() == 1).await;

        let (general, preflight) =
            tokio::join!(hold_all(&pools.general), hold_all(&pools.send_preflight));
        drop(channel_permit);
        gate.entered().await;
        assert_eq!(
            pools.send_admitted.size() - pools.send_admitted.num_idle() as u32,
            1
        );
        gate.release();
        let response = tokio::time::timeout(WAIT, task).await.unwrap().unwrap();
        let status = response.status();
        let answer = body(response).await;
        assert_eq!(status, expected, "{answer}");
        if status == StatusCode::CREATED {
            assert_eq!(answer["created_seq"], 2);
        }
        assert_eq!(admission.queued_sends(), 0);
        drop((general, preflight));
        state.message_delivery.drained().await;
    }
}

#[fukulow_test::test]
async fn excess_distinct_channel_send_waits_for_a_global_permit(pool: PgPool) {
    let admin = crate::test_support::with_connection_budget(&pool, 20);
    let (_, org, sender, _, token) = fixture(&admin).await;
    let state = AppState::for_test(admin).await;
    let pools = app_pools(state.pool.clone());
    let app = crate::app(state.clone(), Default::default());
    let mut holders = Vec::new();
    for _ in 0..4 {
        let id = Uuid::new_v4();
        channel(&pool, org, id, sender, false).await;
        let key = Uuid::new_v4();
        let gate = commit::pause_commit(key);
        let task = start_send(&app, &token, id, input(key, "Holding admitted connection"));
        gate.entered().await;
        holders.push((task, gate));
    }
    let extra = Uuid::new_v4();
    channel(&pool, org, extra, sender, false).await;
    let key = Uuid::new_v4();
    let gate = commit::pause_commit(key);
    let waiting = start_send(&app, &token, extra, input(key, "Waiting for global permit"));
    let admission = state.message_delivery.admission();
    eventually(WAIT, || admission.queued_sends() == 1).await;
    assert_eq!(pools.send_admitted.size(), 4);
    assert_eq!(pools.send_admitted.num_idle(), 0);
    assert_eq!(gate.pending_entries(), 0);

    let (holder, release) = holders.pop().unwrap();
    release.release();
    assert_eq!(holder.await.unwrap().status(), StatusCode::CREATED);
    gate.entered().await;
    assert_eq!(admission.queued_sends(), 0);
    gate.release();
    assert_eq!(waiting.await.unwrap().status(), StatusCode::CREATED);
    for (task, gate) in holders {
        gate.release();
        assert_eq!(task.await.unwrap().status(), StatusCode::CREATED);
    }
    state.message_delivery.drained().await;
}

#[fukulow_test::test]
async fn queued_sends_hold_no_connection(pool: PgPool) {
    let (_, org, sender, channel, token) = fixture(&pool).await;
    let state = AppState::for_test(pool).await;
    let pools = app_pools(state.pool.clone());
    let app = crate::app(state.clone(), Default::default());
    let key = Uuid::new_v4();
    let value = input(key, "Leader");
    let gate = commit::pause_commit(key);
    let leader = start_send(&app, &token, channel, value.clone());
    gate.entered().await;

    let duplicate = start_send(&app, &token, channel, value);
    let cancelled = start_send(&app, &token, channel, input(Uuid::new_v4(), "Detached"));
    let mut queued = Vec::new();
    for _ in 0..19 {
        queued.push(start_send(
            &app,
            &token,
            channel,
            input(Uuid::new_v4(), "Queued"),
        ));
    }
    let delivery = &state.message_delivery;
    eventually(WAIT, || {
        delivery.admission().queued_sends() == 20
            && delivery.send_limiter.waiters((org, sender, key)) == 1
            && pools.send_preflight.num_idle() == pools.send_preflight.size() as usize
            && pools.general.num_idle() == pools.general.size() as usize
    })
    .await;
    assert_eq!(
        pools.send_admitted.size() - pools.send_admitted.num_idle() as u32,
        1
    );
    cancelled.abort();
    assert!(cancelled.await.unwrap_err().is_cancelled());
    gate.release();

    let canonical = body(leader.await.unwrap()).await;
    assert_eq!(canonical["created_seq"], 1);
    let retry = duplicate.await.unwrap();
    assert_eq!(retry.status(), StatusCode::CREATED);
    assert_eq!(body(retry).await, canonical);
    for task in queued {
        assert_eq!(task.await.unwrap().status(), StatusCode::CREATED);
    }
    delivery.drained().await;
    let page = list(&app, &token, channel, "").await;
    let messages = page["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 21);
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["body"] == "Detached")
            .count(),
        1
    );
    assert_eq!(delivery.admission().queued_sends(), 0);
}
