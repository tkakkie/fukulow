use super::*;

enum Resolution {
    Commit,
    Rollback,
    Unresolved,
}

#[fukulow_test::test]
async fn ambiguous_send_group_commit_recovers_every_key_and_replays_without_later_writes(
    pool: PgPool,
) {
    recovery(pool, Resolution::Commit).await;
}

#[fukulow_test::test]
async fn ambiguous_send_group_rollback_reuses_its_full_range_without_a_gap(pool: PgPool) {
    recovery(pool, Resolution::Rollback).await;
}

#[fukulow_test::test]
async fn unresolved_send_group_fences_every_position_and_times_out_without_handoff(pool: PgPool) {
    recovery(pool, Resolution::Unresolved).await;
}

async fn recovery(pool: PgPool, resolution: Resolution) {
    let f = grouped_fixture(&pool).await;
    let limiter = f.state.message_delivery.test_send_limiter().enforce();
    let mut live = watch(&f, 0).await;
    let seed_key = Uuid::new_v4();
    let seed_gate = messages::pause_commit(seed_key);
    let seed = start(&f, "POST", "messages", payload(seed_key, "seed"));
    seed_gate.entered().await;

    let keys = [Uuid::new_v4(), Uuid::new_v4()];
    let gate = messages::pause_commit(keys[0]);
    let pending = messages::ambiguous_commit(keys[0]);
    let a = queue(&f, "messages", payload(keys[0], "a")).await;
    let b = queue(&f, "messages", payload(keys[1], "b")).await;
    seed_gate.release();
    assert_eq!(
        event(&mut live).await["message"],
        json_response(seed.await.unwrap(), StatusCode::CREATED).await
    );

    gate.entered().await;
    assert!(!a.is_finished() && !b.is_finished());
    assert_eq!(stored(&pool, &f).await, 1);
    gate.release();
    let tx = pending.await.unwrap();
    for task in [a, b] {
        let response = task.await.unwrap();
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(
            json_response(response, StatusCode::INTERNAL_SERVER_ERROR).await,
            json!({"error":"internal error"})
        );
    }
    closed(&mut live, 1011).await;
    let charged = limiter.remaining((f.organization, f.member));
    assert_eq!(charged, 7);

    let mut during = f.server.connect(&f.token).await;
    subscribe(&mut during, f.channel, 1).await;
    await_reader(&pool).await;
    assert_eq!(stored(&pool, &f).await, 1);
    assert!(matches!(
        messages::replay_page(&f.state.pool, f.organization, f.channel, 1, 3).await,
        Err(crate::database::InternalError::Invariant)
    ));
    match resolution {
        Resolution::Commit => {
            tx.commit().await.unwrap();
        }
        Resolution::Rollback => {
            tx.rollback().await.unwrap();
            ready(&mut during, f.channel, 1).await;
            silent(&mut during).await;
        }
        Resolution::Unresolved => {
            let other = channel(&pool, f.organization, f.member, false).await;
            assert_eq!(post(&f, other).await["created_seq"], 1);
            tokio::time::pause();
            tokio::time::advance(messages::NOTIFICATION_TIMEOUT).await;
            tokio::time::resume();
            closed(&mut during, 1011).await;
            assert_eq!(stored(&pool, &f).await, 1);
            tx.rollback().await.unwrap();
            let _fresh = watch(&f, 1).await;
            return;
        }
    }
    for (idx, (key, text)) in keys.into_iter().zip(["a", "b"]).enumerate() {
        if matches!(resolution, Resolution::Commit) {
            let replay = event(&mut during).await;
            assert_eq!(replay["message"]["client_message_id"], json!(key));
            assert_eq!(replay["seq"], idx + 2);
            assert_eq!(
                send(&f, &f.token, f.channel, key, text).await,
                replay["message"]
            );
        } else {
            let retry = send(&f, &f.token, f.channel, key, text).await;
            assert_eq!(retry["created_seq"], idx + 2);
            assert_eq!(event(&mut during).await["message"], retry);
        }
    }
    if matches!(resolution, Resolution::Commit) {
        ready(&mut during, f.channel, 3).await;
    }
    assert_eq!(stored(&pool, &f).await, 3);
    assert_eq!(limiter.remaining((f.organization, f.member)), charged);
    f.state.message_delivery.flush().await;
    silent(&mut during).await;
}
