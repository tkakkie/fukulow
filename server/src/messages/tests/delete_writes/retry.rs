use super::*;
use crate::messages::{limiter::Begin, receipts};
use std::time::Duration;

#[fukulow_test::test]
async fn delete_writer_admission_refusal_keeps_the_charge(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let target = f.root().await;
    let op = intent(&target);
    let delivery = &f.state.message_delivery;
    let limit = delivery.send_limiter.enforce();
    let sender = (f.org, f.actor);
    while limit.remaining(sender) > 1 {
        limit.charge(sender).unwrap();
    }
    let admission = delivery.admission();
    let queued: Vec<_> = (0..CHANNEL_QUEUE_CAP)
        .map(|_| admission.reserve_send(f.org, f.channel).unwrap())
        .collect();
    let before = f.snapshot().await;
    let response = f.delete(&target, &op).await;
    assert!(
        (1..=5).contains(
            &response.headers()[header::RETRY_AFTER]
                .to_str()
                .unwrap()
                .parse::<u64>()
                .unwrap()
        )
    );
    error(
        response,
        StatusCode::SERVICE_UNAVAILABLE,
        "send admission unavailable",
    )
    .await;
    assert_eq!(admission.queued_sends(), queued.len());
    drop(queued);
    assert_eq!(limit.remaining(sender), 0);
    error(
        f.delete(&target, &op).await,
        StatusCode::TOO_MANY_REQUESTS,
        "send_rate_limited",
    )
    .await;
    assert_eq!(f.snapshot().await, before);
    limit.advance(Duration::from_secs(1));
    deleted(f.delete(&target, &op).await).await;
}

#[fukulow_test::test]
async fn delete_receipt_precedes_archive_tombstone_version_and_limit_but_binds_intent_and_channel(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    let original = input(Uuid::new_v4(), "original needle");
    let root = sent(&f.app, &f.token, f.channel, original.clone()).await;
    let other_channel = Uuid::new_v4();
    channel(&f.pool, f.org, other_channel, f.actor, false).await;
    let other = sent(
        &f.app,
        &f.token,
        other_channel,
        input(Uuid::new_v4(), "other needle"),
    )
    .await;
    let op = intent(&root);
    let first = deleted(f.delete(&root, &op).await).await;
    sqlx::query("UPDATE channels SET archived_at=now() WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(f.channel)
        .execute(&f.pool)
        .await
        .unwrap();
    let before = f.snapshot().await;
    let replay = deleted(f.delete(&root, &op).await).await;
    assert_eq!(first.outcome_version, replay.outcome_version);
    assert_eq!(json!(first.message), json!(replay.message));
    let mut changed = op.clone();
    changed["expected_version"] = json!(first.outcome_version);
    error(
        f.delete(&root, &changed).await,
        StatusCode::CONFLICT,
        "operation_conflict",
    )
    .await;
    error(
        delete(
            &f.app,
            &f.token,
            other_channel,
            uuid(&other["id"]),
            op.clone(),
        )
        .await,
        StatusCode::CONFLICT,
        "operation_conflict",
    )
    .await;
    let mut older_generation = op.clone();
    older_generation["history_generation"] = json!(Uuid::new_v4());
    error(
        f.delete(&root, &older_generation).await,
        StatusCode::CONFLICT,
        "history_generation_changed",
    )
    .await;
    error(
        f.delete(&root, &intent(&root)).await,
        StatusCode::CONFLICT,
        "channel_archived",
    )
    .await;
    let replay_send = sent(&f.app, &f.token, f.channel, original.clone()).await;
    assert_eq!(replay_send, json!(first.message));
    let mut different = original;
    different["body"] = json!("changed original");
    let response = send(&f.app, &f.token, f.channel, different).await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert_eq!(f.snapshot().await, before);

    sqlx::query("UPDATE channels SET archived_at=NULL WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(f.channel)
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE operation_receipts SET created_at=now()-interval '7 days' WHERE organization_id=$1",
    )
    .bind(f.org)
    .execute(&f.pool)
    .await
    .unwrap();
    error(
        f.delete(&root, &op).await,
        StatusCode::CONFLICT,
        "message_deleted",
    )
    .await;
    assert_eq!(receipts::purge(&f.state.pool, f.org).await.unwrap(), 1);
    error(
        f.delete(&root, &op).await,
        StatusCode::CONFLICT,
        "message_deleted",
    )
    .await;
    deleted(delete(&f.app, &f.token, other_channel, uuid(&other["id"]), op).await).await;
    assert_eq!(f.snapshot().await["receipts"][0]["kind"], "delete");
}

#[fukulow_test::test]
async fn delete_shares_send_tokens_but_free_receipts_and_pre_limiter_denials_cost_nothing(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    let root = f.root().await;
    let other = f.root().await;
    let limit = f.state.message_delivery.send_limiter.enforce();
    let sender = (f.org, f.actor);
    let bad = json!({"operation_id":Uuid::new_v4(), "expected_version":100});
    for _ in 0..super::super::super::limiter::BURST {
        error(
            f.delete(&root, &bad).await,
            StatusCode::CONFLICT,
            "version_conflict",
        )
        .await;
    }
    let op = intent(&root);
    deleted(f.delete(&root, &op).await).await;
    for _ in 2..super::super::super::limiter::BURST {
        limit.charge(sender).unwrap();
    }
    sent(
        &f.app,
        &f.token,
        f.channel,
        input(Uuid::new_v4(), "last token send"),
    )
    .await;
    let before = f.snapshot().await;
    let response = f.delete(&other, &intent(&other)).await;
    assert_eq!(response.headers()[header::RETRY_AFTER], "1");
    error(response, StatusCode::TOO_MANY_REQUESTS, "send_rate_limited").await;
    error(
        send(
            &f.app,
            &f.token,
            f.channel,
            input(Uuid::new_v4(), "over the limit"),
        )
        .await,
        StatusCode::TOO_MANY_REQUESTS,
        "send_rate_limited",
    )
    .await;
    deleted(f.delete(&root, &op).await).await;
    assert_eq!(before, f.snapshot().await);
}

#[fukulow_test::test]
async fn delete_ignores_send_waiters_and_keeps_unknown_send_credit(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let root = f.root().await;
    let limit = f.state.message_delivery.send_limiter.enforce();
    let op = intent(&root);
    let key = (f.org, f.actor, uuid(&op["operation_id"]));
    let Begin::Leader(mut lead) = limit.begin(key, 99).unwrap() else {
        panic!("new key")
    };
    lead.charge().unwrap();
    let Begin::Wait(waiter, true) = limit.begin(key, 99).unwrap() else {
        panic!("in-flight key")
    };
    deleted(f.delete(&root, &op).await).await;
    assert_eq!(limit.waiters(key), 1);
    assert!(!waiter.has_changed().unwrap());
    lead.executing();
    lead.settle(true, None);
    let second = f.root().await;
    let mut op = intent(&second);
    op["operation_id"] = json!(key.2);
    error(
        f.delete(&second, &op).await,
        StatusCode::CONFLICT,
        "operation_conflict",
    )
    .await;
    let fresh = intent(&second);
    let distinct = (f.org, f.actor, uuid(&fresh["operation_id"]));
    let Begin::Leader(mut lead) = limit.begin(distinct, 3).unwrap() else {
        panic!("new key")
    };
    lead.charge().unwrap();
    lead.executing();
    lead.settle(true, None);
    deleted(f.delete(&second, &fresh).await).await;
    let Begin::Leader(mut retry) = limit.begin(distinct, 3).unwrap() else {
        panic!("unknown key")
    };
    while limit.charge((f.org, f.actor)).is_ok() {}
    retry.charge().unwrap();
}

#[fukulow_test::test]
async fn delete_locked_refusal_burns_token_and_unknown_commit_that_commits_retries_free(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    let root = f.root().await;
    let other = f.root().await;
    let limit = f.state.message_delivery.send_limiter.enforce();
    for _ in 1..super::super::super::limiter::BURST {
        limit.charge((f.org, f.actor)).unwrap();
    }
    let op = intent(&root);
    let gate = history::pause_delete_preflight(uuid(&op["operation_id"]));
    let writer = {
        let (app, token, channel, id, op) = (
            f.app.clone(),
            f.token.clone(),
            f.channel,
            uuid(&root["id"]),
            op.clone(),
        );
        tokio::spawn(async move { delete(&app, &token, channel, id, op).await })
    };
    gate.entered().await;
    sqlx::query("UPDATE channels SET archived_at=now() WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(f.channel)
        .execute(&f.pool)
        .await
        .unwrap();
    gate.release();
    error(
        writer.await.unwrap(),
        StatusCode::CONFLICT,
        "channel_archived",
    )
    .await;
    sqlx::query("UPDATE channels SET archived_at=NULL WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(f.channel)
        .execute(&f.pool)
        .await
        .unwrap();
    error(
        f.delete(&root, &op).await,
        StatusCode::TOO_MANY_REQUESTS,
        "send_rate_limited",
    )
    .await;
    limit.advance(Duration::from_secs(1));
    let commit = ambiguous_commit(uuid(&op["operation_id"]));
    assert_error(
        f.delete(&root, &op).await,
        StatusCode::INTERNAL_SERVER_ERROR,
    )
    .await;
    let pending = commit.await.unwrap();
    assert!(f.snapshot().await["log"].is_null());
    pending.commit().await.unwrap();
    deleted(f.delete(&root, &op).await).await;
    error(
        f.delete(&other, &intent(&other)).await,
        StatusCode::TOO_MANY_REQUESTS,
        "send_rate_limited",
    )
    .await;
}

#[fukulow_test::test]
async fn delete_each_transaction_write_failure_rolls_back_and_publishes_no_gap(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (reader, _) = f.member().await;
    let target = sent(
        &f.app,
        &f.token,
        f.channel,
        json!({
            "client_message_id": Uuid::new_v4(),
            "body":format!("needle @{{member:{reader}}}"),
            "topic_name":"Atomic"
        }),
    )
    .await;
    f.state.message_delivery.flush().await;
    let mut queue = f.state.message_delivery.queue(f.org, (reader, 0), 16);
    queue.subscribe(f.channel);
    let op = intent(&target);
    let before = f.snapshot().await;
    sqlx::raw_sql("CREATE FUNCTION fail_delete_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced test rollback'; END $$;")
        .execute(&f.pool).await.unwrap();
    for (table, action) in [
        ("operation_receipts", "INSERT"),
        ("messages", "UPDATE"),
        ("message_count_corrections", "INSERT"),
        ("message_mentions", "UPDATE"),
        ("message_search_terms", "DELETE"),
        ("topics", "UPDATE"),
        ("channel_log", "INSERT"),
        ("channel_message_sequences", "UPDATE"),
    ] {
        sqlx::raw_sql(&format!("CREATE TRIGGER fail_delete_write BEFORE {action} ON {table} FOR EACH STATEMENT EXECUTE FUNCTION fail_delete_write()"))
            .execute(&f.pool).await.unwrap();
        assert_error(
            f.delete(&target, &op).await,
            StatusCode::INTERNAL_SERVER_ERROR,
        )
        .await;
        assert_eq!(f.snapshot().await, before, "{table}");
        f.state.message_delivery.flush().await;
        assert!(queue.events.try_recv().is_err(), "{table}");
        sqlx::raw_sql(&format!("DROP TRIGGER fail_delete_write ON {table}"))
            .execute(&f.pool)
            .await
            .unwrap();
    }
    assert_eq!(
        deleted(f.delete(&target, &op).await).await.outcome_version,
        2
    );
    f.state.message_delivery.flush().await;
    let frame = queue.events.try_recv().unwrap();
    assert_eq!(frame.seq, 2);
    assert!(queue.events.try_recv().is_err());
}

#[fukulow_test::test]
async fn delete_bucket_cap_returns_send_limiter_503_without_writes(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let target = f.root().await;
    let limit = f.state.message_delivery.send_limiter.enforce();
    for _ in 0..super::super::super::limiter::MAX_BUCKETS {
        limit.charge((f.org, Uuid::new_v4())).unwrap();
    }
    let op = intent(&target);
    let before = f.snapshot().await;
    let response = f.delete(&target, &op).await;
    assert_eq!(response.headers()[header::RETRY_AFTER], "1");
    error(
        response,
        StatusCode::SERVICE_UNAVAILABLE,
        "send limiter unavailable",
    )
    .await;
    assert_eq!(f.snapshot().await, before);
    limit.advance(Duration::from_secs(1));
    deleted(f.delete(&target, &op).await).await;
}

#[fukulow_test::test]
async fn delete_unknown_commit_that_rolls_back_requires_another_token(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let target = f.root().await;
    let op = intent(&target);
    let limit = f.state.message_delivery.send_limiter.enforce();
    for _ in 1..super::super::super::limiter::BURST {
        limit.charge((f.org, f.actor)).unwrap();
    }
    let before = f.snapshot().await;
    let pending = ambiguous_commit(uuid(&op["operation_id"]));
    assert_error(
        f.delete(&target, &op).await,
        StatusCode::INTERNAL_SERVER_ERROR,
    )
    .await;
    pending.await.unwrap().rollback().await.unwrap();
    error(
        f.delete(&target, &op).await,
        StatusCode::TOO_MANY_REQUESTS,
        "send_rate_limited",
    )
    .await;
    assert_eq!(f.snapshot().await, before);
    limit.advance(Duration::from_secs(1));
    assert_eq!(
        deleted(f.delete(&target, &op).await).await.outcome_version,
        2
    );
}
