//! Exercise flag-on Send groups across the HTTP and WebSocket boundary.

use super::*;
use crate::test_support::eventually;
use axum::response::Response;
use tokio::task::JoinHandle;

mod access;
mod ambiguity;

const WAIT: Duration = Duration::from_secs(5);

async fn grouped_fixture(pool: &PgPool) -> Fixture {
    let admin = crate::test_support::with_connection_budget(pool, 20);
    socket_server::fixture_configured(&admin, &admin, |state| {
        state.message_delivery.enable_send_fifo();
    })
    .await
}

fn start(f: &Fixture, method: &str, tail: &str, value: Value) -> JoinHandle<Response> {
    let app = f.app.clone();
    let token = f.token.clone();
    let method = method.to_owned();
    let path = format!("/api/v1/channels/{}/{}", f.channel, tail);
    tokio::spawn(async move { request(&app, &method, &path, &token, value).await })
}

fn payload(key: Uuid, body: &str) -> Value {
    json!({"client_message_id": key, "body": body})
}

async fn queue(f: &Fixture, tail: &str, value: Value) -> JoinHandle<Response> {
    let delivery = &f.state.message_delivery;
    let depth = delivery.fifo_depth();
    let task = start(f, "POST", tail, value);
    eventually(WAIT, || delivery.fifo_depth() == depth + 1).await;
    task
}

async fn json_response(response: Response, expected: StatusCode) -> Value {
    let status = response.status();
    let result: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 256 * 1024).await.unwrap()).unwrap();
    assert_eq!(status, expected, "{result}");
    result
}

async fn stored(pool: &PgPool, f: &Fixture) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM messages WHERE organization_id=$1 AND channel_id=$2")
        .bind(f.organization)
        .bind(f.channel)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn watch(f: &Fixture, after: i64) -> Client {
    let mut socket = f.server.connect(&f.token).await;
    subscribe(&mut socket, f.channel, after).await;
    ready(&mut socket, f.channel, after).await;
    socket
}

async fn await_reader(pool: &PgPool) {
    wait_blocked(
        pool,
        Blocked::Advisory(Advisory::Query("%pg_advisory_xact_lock_shared%")),
        Count::AtLeast(1),
        WAIT,
    )
    .await;
}

#[fukulow_test::test]
async fn three_send_groups_commit_atomically_and_later_publisher_fills_both_ranges(pool: PgPool) {
    let f = grouped_fixture(&pool).await;
    let mut live = watch(&f, 0).await;
    let seed_key = Uuid::new_v4();
    let seed_gate = messages::pause_commit(seed_key);
    let seed = start(&f, "POST", "messages", payload(seed_key, "seed"));
    seed_gate.entered().await;

    let keys: Vec<_> = (0..18).map(|_| Uuid::new_v4()).collect();
    let commits = [0, 8, 16].map(|i| messages::pause_commit(keys[i]));
    let earlier = [0, 8].map(|i| messages::pause_publication(keys[i]));
    let mut sends = Vec::new();
    for &key in &keys {
        sends.push(queue(&f, "messages", payload(key, "grouped")).await);
    }
    seed_gate.release();
    let seed = json_response(seed.await.unwrap(), StatusCode::CREATED).await;
    assert_eq!(event(&mut live).await["message"], seed);

    for (batch, (range, gate)) in [
        (0..8, &commits[0]),
        (8..16, &commits[1]),
        (16..18, &commits[2]),
    ]
    .into_iter()
    .enumerate()
    {
        gate.entered().await;
        assert_eq!(stored(&pool, &f).await, 1 + range.start as i64);
        assert!(sends[range.clone()].iter().all(|send| !send.is_finished()));
        let read = start(&f, "GET", "events?after_seq=0", Value::Null);
        await_reader(&pool).await;
        assert!(!read.is_finished());
        gate.release();
        let page = json_response(read.await.unwrap(), StatusCode::OK).await;
        let events = page["events"].as_array().unwrap();
        assert_eq!(events.len(), 1 + range.end);
        assert_eq!(events[range.end]["seq"], 1 + range.end);
        if let Some(earlier) = earlier.get(batch) {
            earlier.entered().await;
        }
    }

    // The third publisher owns the cursor while both earlier publishers are parked.
    let mut live_events = Vec::new();
    for (index, (task, key)) in sends.into_iter().zip(&keys).enumerate() {
        let ack = json_response(task.await.unwrap(), StatusCode::CREATED).await;
        assert_eq!(ack["created_seq"], index + 2);
        assert_eq!(ack["client_message_id"], json!(key));
        let next = event(&mut live).await;
        assert_eq!(next["seq"], index + 2);
        assert_eq!(next["message"], ack);
        live_events.push(next);
    }
    for gate in earlier {
        gate.release();
    }
    f.state.message_delivery.flush().await;
    silent(&mut live).await;
    let mut replay = f.server.connect(&f.token).await;
    subscribe(&mut replay, f.channel, 1).await;
    for live in live_events {
        assert_eq!(event(&mut replay).await, live);
    }
    ready(&mut replay, f.channel, 19).await;
}

#[fukulow_test::test]
async fn send_groups_and_move_delimit_each_other_and_reply_inherits_moved_topic(pool: PgPool) {
    for move_first in [false, true] {
        let f = grouped_fixture(&pool).await;
        let root = post(&f, f.channel).await;
        let mut socket = watch(&f, 1).await;
        let seed_key = Uuid::new_v4();
        let seed_gate = messages::pause_commit(seed_key);
        let seed = start(&f, "POST", "messages", payload(seed_key, "seed"));
        seed_gate.entered().await;
        let root_id = root["id"].as_str().unwrap();
        let operation = Uuid::new_v4();
        let move_tail = format!("messages/{root_id}/move");
        let movement =
            json!({"operation_id": operation, "expected_version": 1, "topic_name": "Moved"});
        let mut moving = None;
        if move_first {
            moving = Some(queue(&f, &move_tail, movement.clone()).await);
        }

        let first = Uuid::new_v4();
        let first_gate = messages::pause_commit(first);
        let a = queue(&f, "messages", payload(first, "a")).await;
        let b = queue(&f, "messages", payload(Uuid::new_v4(), "b")).await;
        if !move_first {
            moving = Some(queue(&f, &move_tail, movement).await);
        }
        let reply = queue(
            &f,
            "messages",
            json!({"client_message_id":Uuid::new_v4(), "reply_to":root_id, "body":"reply"}),
        )
        .await;
        let last = Uuid::new_v4();
        let last_gate = messages::pause_commit(last);
        let c = queue(&f, "messages", payload(last, "c")).await;
        let d = queue(&f, "messages", payload(Uuid::new_v4(), "d")).await;

        seed_gate.release();
        json_response(seed.await.unwrap(), StatusCode::CREATED).await;
        first_gate.entered().await;
        assert!(!a.is_finished() && !b.is_finished());
        assert_eq!(stored(&pool, &f).await, 2);
        first_gate.release();
        let moved = json_response(moving.unwrap().await.unwrap(), StatusCode::OK).await;
        assert_eq!(moved["move_seq"], if move_first { 3 } else { 5 });
        let topic = &moved["destination_topic_id"];
        let reply = json_response(reply.await.unwrap(), StatusCode::CREATED).await;
        assert_eq!(reply["created_seq"], 6);
        assert_eq!(&reply["topic_id"], topic);
        assert_eq!(reply["reply_root_id"], root_id);

        last_gate.entered().await;
        assert!(!c.is_finished() && !d.is_finished());
        assert_eq!(stored(&pool, &f).await, 5);
        last_gate.release();
        for (task, position) in [a, b, c, d].into_iter().zip(if move_first {
            [4, 5, 7, 8]
        } else {
            [3, 4, 7, 8]
        }) {
            let ack = json_response(task.await.unwrap(), StatusCode::CREATED).await;
            assert_eq!(ack["created_seq"], position);
            assert!(ack["topic_id"].is_null());
        }
        for position in 2..=8 {
            let live = event(&mut socket).await;
            assert_eq!(live["seq"], position);
            if live["seq"] == moved["move_seq"] {
                assert_eq!(live["kind"], "move");
                assert!(live.get("message").is_none());
            }
        }
        let topics = json_response(
            start(&f, "GET", "topics", Value::Null).await.unwrap(),
            StatusCode::OK,
        )
        .await;
        assert_eq!(topics["topics"][0]["message_count"], 2);
        assert_eq!(topics["as_of_seq"], 8);
        let expired = json_response(
            start(&f, "GET", "timeline?as_of_seq=2", Value::Null)
                .await
                .unwrap(),
            StatusCode::CONFLICT,
        )
        .await;
        assert_eq!(expired, json!({"error":"snapshot_expired"}));
    }
}

#[fukulow_test::test]
async fn flag_off_keeps_one_commit_per_send_and_the_same_ack_and_delivery(pool: PgPool) {
    let f = fixture(&pool).await;
    assert!(f.state.message_delivery.spawn_send_fifo_sampler().is_none());
    let mut socket = watch(&f, 0).await;
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    let first_gate = messages::pause_commit(first);
    let second_gate = messages::pause_commit(second);
    let a = start(&f, "POST", "messages", payload(first, "first"));
    first_gate.entered().await;
    let b = start(&f, "POST", "messages", payload(second, "second"));
    assert!(!a.is_finished() && !b.is_finished());
    first_gate.release();
    second_gate.entered().await;
    let ack = json_response(a.await.unwrap(), StatusCode::CREATED).await;
    let live = event(&mut socket).await;
    assert_eq!(ack, live["message"]);
    assert_eq!(live["seq"], 1);
    assert_eq!(stored(&pool, &f).await, 1);
    assert!(!b.is_finished());
    second_gate.release();
    let ack = json_response(b.await.unwrap(), StatusCode::CREATED).await;
    let live = event(&mut socket).await;
    assert_eq!(ack, live["message"]);
    assert_eq!(live["seq"], 2);
}

#[fukulow_test::test]
async fn same_key_waiters_within_and_across_send_groups_charge_allocate_and_publish_once(
    pool: PgPool,
) {
    let f = grouped_fixture(&pool).await;
    let limiter = f.state.message_delivery.test_send_limiter().enforce();
    let mut socket = watch(&f, 0).await;
    let seed_key = Uuid::new_v4();
    let seed_gate = messages::pause_commit(seed_key);
    let seed = start(&f, "POST", "messages", payload(seed_key, "seed"));
    seed_gate.entered().await;

    let keys: Vec<_> = (0..9).map(|_| Uuid::new_v4()).collect();
    let first_commit = messages::pause_commit(keys[0]);
    let next_commit = messages::pause_commit(keys[8]);
    let mut sends = Vec::new();
    for &key in &keys {
        sends.push(queue(&f, "messages", payload(key, "original")).await);
    }
    let same = start(&f, "POST", "messages", payload(keys[0], "original"));
    let changed = start(&f, "POST", "messages", payload(keys[0], "changed"));
    let in_next = start(&f, "POST", "messages", payload(keys[8], "original"));
    eventually(WAIT, || {
        limiter.waiters((f.organization, f.member, keys[0])) == 2
            && limiter.waiters((f.organization, f.member, keys[8])) == 1
    })
    .await;
    assert_eq!(limiter.remaining((f.organization, f.member)), 0);
    assert_eq!(f.state.message_delivery.fifo_depth(), 9);
    seed_gate.release();
    json_response(seed.await.unwrap(), StatusCode::CREATED).await;

    first_commit.entered().await;
    assert!(!same.is_finished() && !changed.is_finished() && !in_next.is_finished());
    first_commit.release();
    next_commit.entered().await;
    let first = json_response(same.await.unwrap(), StatusCode::CREATED).await;
    assert_eq!(first["created_seq"], 2);
    assert_eq!(
        json_response(changed.await.unwrap(), StatusCode::CONFLICT).await,
        json!({
            "error":"client message id reused with different body, channel, Topic or reply target"
        })
    );
    assert_eq!(
        send(&f, &f.token, f.channel, keys[0], "original").await,
        first
    );
    assert!(!in_next.is_finished());
    next_commit.release();
    let last = json_response(in_next.await.unwrap(), StatusCode::CREATED).await;
    assert_eq!(last["created_seq"], 10);
    assert_eq!(event(&mut socket).await["seq"], 1);
    for (index, (task, key)) in sends.into_iter().zip(keys).enumerate() {
        let ack = json_response(task.await.unwrap(), StatusCode::CREATED).await;
        assert_eq!(ack["client_message_id"], json!(key));
        assert_eq!(ack["created_seq"], index + 2);
        assert_eq!(event(&mut socket).await["message"], ack);
    }
    assert_eq!(stored(&pool, &f).await, 10);
    assert_eq!(limiter.remaining((f.organization, f.member)), 0);
    assert_eq!(limiter.pending(), 0);
    f.state.message_delivery.flush().await;
    silent(&mut socket).await;
}

#[fukulow_test::test]
async fn rejected_group_ticket_and_definite_commit_failure_leave_gapless_successes(pool: PgPool) {
    let f = grouped_fixture(&pool).await;
    sqlx::raw_sql(
        "CREATE FUNCTION reject_group_commit() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
            IF NEW.body = 'deferred failure' THEN
                RAISE EXCEPTION 'definite rollback' USING ERRCODE = '23514';
            END IF;
            RETURN NEW;
         END $$;
         CREATE CONSTRAINT TRIGGER reject_group_commit AFTER INSERT ON messages
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_group_commit();",
    )
    .execute(&pool)
    .await
    .unwrap();
    let mut socket = watch(&f, 0).await;
    let seed_key = Uuid::new_v4();
    let blocked = messages::pause_commit(seed_key);
    let seed = start(&f, "POST", "messages", payload(seed_key, "seed"));
    blocked.entered().await;

    let key = Uuid::new_v4();
    let group = messages::pause_commit(key);
    let a = queue(&f, "messages", payload(key, "a")).await;
    let generation: Uuid =
        sqlx::query_scalar("SELECT history_generation FROM organizations WHERE organization_id=$1")
            .bind(f.organization)
            .fetch_one(&pool)
            .await
            .unwrap();
    let stale = queue(
        &f,
        "messages",
        json!({"client_message_id":Uuid::new_v4(), "body":"stale", "history_generation":generation}),
    ).await;
    let failed = queue(&f, "messages", payload(Uuid::new_v4(), "deferred failure")).await;
    let b = queue(&f, "messages", payload(Uuid::new_v4(), "b")).await;
    assert_eq!(
        crate::auth::history::rotate(&pool, Some(f.organization))
            .await
            .unwrap(),
        1
    );
    blocked.release();
    json_response(seed.await.unwrap(), StatusCode::CREATED).await;
    assert_eq!(event(&mut socket).await["seq"], 1);

    group.entered().await;
    assert_eq!(stored(&pool, &f).await, 1);
    group.release();
    for (task, seq) in [(a, 2), (b, 3)] {
        let ack = json_response(task.await.unwrap(), StatusCode::CREATED).await;
        assert_eq!(ack["created_seq"], seq);
        assert_eq!(event(&mut socket).await["message"], ack);
    }
    assert_eq!(
        json_response(stale.await.unwrap(), StatusCode::CONFLICT).await,
        json!({"error":"history_generation_changed"})
    );
    assert_eq!(
        json_response(failed.await.unwrap(), StatusCode::INTERNAL_SERVER_ERROR).await,
        json!({"error":"internal error"})
    );
    assert_eq!(stored(&pool, &f).await, 3);
    f.state.message_delivery.flush().await;
    silent(&mut socket).await;
}

#[fukulow_test::test]
async fn send_group_gap_overflow_replays_the_entire_range(pool: PgPool) {
    let f = grouped_fixture(&pool).await;
    let mut live = watch(&f, 0).await;
    let seed = Uuid::new_v4();
    let blocked = messages::pause_commit(seed);
    let head = start(&f, "POST", "messages", payload(seed, "seed"));
    blocked.entered().await;

    let first = Uuid::new_v4();
    let first_commit = messages::pause_commit(first);
    let mut paused = Vec::new();
    let mut sends = Vec::new();
    for index in 0..58 {
        let key = if index == 0 { first } else { Uuid::new_v4() };
        if index < 56 && index % 8 == 0 {
            paused.push(messages::pause_publication(key));
        }
        sends.push(queue(&f, "messages", payload(key, "group")).await);
    }
    blocked.release();
    json_response(head.await.unwrap(), StatusCode::CREATED).await;
    assert_eq!(event(&mut live).await["seq"], 1);
    first_commit.entered().await;
    first_commit.release();
    for (index, send) in sends.into_iter().enumerate() {
        let ack = json_response(send.await.unwrap(), StatusCode::CREATED).await;
        assert_eq!(ack["created_seq"], index + 2);
    }
    for gate in &paused {
        gate.entered().await;
    }
    closed(&mut live, 1011).await;
    let mut retry = f.server.connect(&f.token).await;
    subscribe(&mut retry, f.channel, 1).await;
    for seq in 2..=59 {
        assert_eq!(event(&mut retry).await["seq"], seq);
    }
    ready(&mut retry, f.channel, 59).await;
    for gate in paused {
        gate.release();
    }
    f.state.message_delivery.flush().await;
    let next = post(&f, f.channel).await;
    assert_eq!(next["created_seq"], 60);
    assert_eq!(event(&mut retry).await["message"], next);
    silent(&mut retry).await;
}
