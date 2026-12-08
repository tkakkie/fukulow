use super::*;
use crate::messages::{limiter, receipts};
use std::time::Duration;

#[fukulow_test::test]
async fn edit_receipts_bind_kind_target_channel_and_exact_intent_until_expiry(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let send = input(Uuid::new_v4(), "original oldneedle");
    let root = sent(&f.app, &f.token, f.channel, send.clone()).await;
    let other = f.root().await;
    let other_channel = Uuid::new_v4();
    channel(&f.pool, f.org, other_channel, f.actor, false).await;
    let foreign_target = f.post(&f.token, other_channel, "same Organization").await;
    let limit = f.state.message_delivery.send_limiter.enforce();
    let sender = (f.org, f.actor);
    let op = intent(&root, "newneedle shared");
    let first = edited(f.edit(&root, &op).await).await;
    let version = first.outcome_version;
    let id = first.message.id;
    assert_ne!(version, first.message.created_seq);
    let before = f.snapshot().await;
    let remaining = limit.remaining(sender);

    // Discard the first response, then resolve the same operation from its receipt.
    assert_eq!(json!(edited(f.edit(&root, &op).await).await), json!(first));
    let mut changed_body = op.clone();
    changed_body["body"] = json!("newneedle shared ");
    let mut changed_version = op.clone();
    changed_version["expected_version"] = json!(version);
    for (channel, target, input) in [
        (f.channel, id, changed_body),
        (f.channel, id, changed_version),
        (f.channel, uuid(&other["id"]), op.clone()),
        (other_channel, uuid(&foreign_target["id"]), op.clone()),
    ] {
        error(
            edit(&f.app, &f.token, channel, target, input).await,
            StatusCode::CONFLICT,
            "operation_conflict",
        )
        .await;
    }
    let delete = request(
        &f.app,
        "POST",
        &format!("/api/v1/channels/{}/messages/{id}/delete", f.channel),
        &f.token,
        json!({"operation_id":op["operation_id"],"expected_version":version}),
    )
    .await;
    error(delete, StatusCode::CONFLICT, "operation_conflict").await;

    let canonical_send = sent(&f.app, &f.token, f.channel, send.clone()).await;
    assert_eq!(canonical_send["body"], "newneedle shared");
    for field in ["id", "created_seq", "version", "edited_at", "mentions"] {
        assert_eq!(canonical_send[field], json!(first.message)[field]);
    }
    let mut changed_send = send;
    changed_send["body"] = json!("newneedle shared");
    assert_error(
        super::send(&f.app, &f.token, f.channel, changed_send).await,
        StatusCode::CONFLICT,
    )
    .await;
    assert_eq!(f.snapshot().await, before);
    assert_eq!(limit.remaining(sender), remaining);

    let second = edited(
        f.edit(&root, &intent(&json!(first.message), "newest body"))
            .await,
    )
    .await;
    let replay = edited(f.edit(&root, &op).await).await;
    assert_eq!(replay.outcome_version, version);
    assert_eq!(json!(replay.message), json!(second.message));

    sqlx::query("UPDATE operation_receipts SET created_at=now()-interval '7 days' WHERE organization_id=$1 AND operation_id=$2")
        .bind(f.org).bind(uuid(&op["operation_id"])).execute(&f.pool).await.unwrap();
    let before = f.snapshot().await;
    let remaining = limit.remaining(sender);
    error(
        f.edit(&root, &op).await,
        StatusCode::CONFLICT,
        "version_conflict",
    )
    .await;
    assert_eq!(f.snapshot().await, before);
    assert_eq!(limit.remaining(sender), remaining);
    assert_eq!(receipts::purge(&f.state.pool, f.org).await.unwrap(), 1);
    edited(f.edit(&other, &op_with_version(op, &other)).await).await;
}

fn op_with_version(mut op: Value, target: &Value) -> Value {
    op["expected_version"] = target["version"].clone();
    op
}

#[fukulow_test::test]
async fn edit_unchanged_body_writes_only_receipt_and_consumes_one_shared_token(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let root = f.root().await;
    let target = f.root().await;
    let mut queue = f.queue(f.channel).await;
    let limit = f.state.message_delivery.send_limiter.enforce();
    let sender = (f.org, f.actor);
    let op = intent(&root, root["body"].as_str().unwrap());
    let mut before = f.snapshot().await;
    let unchanged = edited(f.edit(&root, &op).await).await;
    let mut after = f.snapshot().await;
    assert_eq!(unchanged.outcome_version, root["version"].as_i64().unwrap());
    assert_eq!(unchanged.message.edited_at, None);
    assert!(after["receipts"][0]["outcome_event_seq"].is_null());
    before.as_object_mut().unwrap().remove("receipts");
    after.as_object_mut().unwrap().remove("receipts");
    assert_eq!(after, before);
    f.assert_quiet(&mut queue).await;
    assert_eq!(limit.remaining(sender), limiter::BURST - 1);

    while limit.remaining(sender) > 2 {
        limit.charge(sender).unwrap();
    }
    let target_id = uuid(&target["id"]);
    let deletion = request(
        &f.app,
        "POST",
        &format!("/api/v1/channels/{}/messages/{target_id}/delete", f.channel),
        &f.token,
        json!({"operation_id":Uuid::new_v4(),"expected_version":target["version"]}),
    )
    .await;
    assert_eq!(deletion.status(), StatusCode::OK);
    assert_eq!(limit.remaining(sender), 1);
    f.post(&f.token, f.channel, "last shared token").await;
    assert_eq!(limit.remaining(sender), 0);
    let before = f.snapshot().await;
    let response = f.edit(&root, &intent(&root, "new body")).await;
    assert_eq!(response.headers()[header::RETRY_AFTER], "1");
    error(response, StatusCode::TOO_MANY_REQUESTS, "send_rate_limited").await;
    error(
        send(
            &f.app,
            &f.token,
            f.channel,
            input(Uuid::new_v4(), "too many"),
        )
        .await,
        StatusCode::TOO_MANY_REQUESTS,
        "send_rate_limited",
    )
    .await;
    edited(f.edit(&root, &op).await).await;
    assert_eq!(f.snapshot().await, before);
}

#[fukulow_test::test]
async fn edit_writer_queue_and_bucket_caps_have_distinct_charges(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let root = f.root().await;
    let op = intent(&root, "replacement");
    let limit = f.state.message_delivery.send_limiter.enforce();
    let sender = (f.org, f.actor);
    for _ in 0..limiter::MAX_BUCKETS {
        limit.charge((f.org, Uuid::new_v4())).unwrap();
    }
    let before = f.snapshot().await;
    let response = f.edit(&root, &op).await;
    assert_eq!(response.headers()[header::RETRY_AFTER], "1");
    error(
        response,
        StatusCode::SERVICE_UNAVAILABLE,
        "send limiter unavailable",
    )
    .await;
    assert_eq!(f.snapshot().await, before);
    limit.advance(Duration::from_secs(1));
    let admission = f.state.message_delivery.admission();
    let queued: Vec<_> = (0..CHANNEL_QUEUE_CAP)
        .map(|_| admission.reserve_send(f.org, f.channel).unwrap())
        .collect();
    let response = f.edit(&root, &op).await;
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
    assert_eq!(f.snapshot().await, before);
    assert_eq!(limit.remaining(sender), limiter::BURST - 1);
    drop(queued);
    edited(f.edit(&root, &op).await).await;
    assert_eq!(limit.remaining(sender), limiter::BURST - 2);
}

#[fukulow_test::test]
async fn edit_rolls_back_each_write_and_recovers_gaplessly(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let root = f.root().await;
    let mut queue = f.queue(f.channel).await;
    let op = intent(&root, "newneedle shared");
    let before = f.snapshot().await;
    let limit = f.state.message_delivery.send_limiter.enforce();
    sqlx::raw_sql("CREATE FUNCTION fail_edit_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced Edit rollback'; END $$;")
        .execute(&f.pool).await.unwrap();
    for (table, action) in [
        ("operation_receipts", "INSERT"),
        ("messages", "UPDATE"),
        ("channel_log", "INSERT"),
        ("channel_message_sequences", "UPDATE"),
        ("message_search_terms", "DELETE"),
        ("message_search_terms", "INSERT"),
    ] {
        let remaining = limit.remaining((f.org, f.actor));
        sqlx::raw_sql(&format!("CREATE TRIGGER fail_edit_write BEFORE {action} ON {table} FOR EACH STATEMENT EXECUTE FUNCTION fail_edit_write()"))
            .execute(&f.pool).await.unwrap();
        error(
            f.edit(&root, &op).await,
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal error",
        )
        .await;
        assert_eq!(limit.remaining((f.org, f.actor)), remaining - 1);
        assert_eq!(f.snapshot().await, before, "{table}");
        f.assert_quiet(&mut queue).await;
        sqlx::raw_sql(&format!("DROP TRIGGER fail_edit_write ON {table}"))
            .execute(&f.pool)
            .await
            .unwrap();
    }
    assert_eq!(edited(f.edit(&root, &op).await).await.outcome_version, 2);
    f.state.message_delivery.flush().await;
    assert_eq!(queue.events.try_recv().unwrap().seq, 2);
    f.assert_quiet(&mut queue).await;
}

#[fukulow_test::test]
async fn edit_unknown_commit_retries_free_only_if_it_committed(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let limit = f.state.message_delivery.send_limiter.enforce();
    let sender = (f.org, f.actor);
    for commits in [false, true] {
        limit.advance(Duration::from_secs(30));
        let root = f.root().await;
        let op = intent(&root, "replacement");
        while limit.remaining(sender) > 1 {
            limit.charge(sender).unwrap();
        }
        let before = f.snapshot().await;
        let pending = ambiguous_commit(uuid(&op["operation_id"]));
        error(
            f.edit(&root, &op).await,
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal error",
        )
        .await;
        assert_eq!(f.snapshot().await, before);
        let pending = pending.await.unwrap();
        if commits {
            pending.commit().await.unwrap();
        } else {
            pending.rollback().await.unwrap();
            error(
                f.edit(&root, &op).await,
                StatusCode::TOO_MANY_REQUESTS,
                "send_rate_limited",
            )
            .await;
            assert_eq!(f.snapshot().await, before);
            limit.advance(Duration::from_secs(1));
        }
        let confirmed = edited(f.edit(&root, &op).await).await;
        assert_eq!(
            confirmed.outcome_version,
            root["version"].as_i64().unwrap() + 1
        );
        assert_eq!(limit.remaining(sender), 0);
    }
}

#[fukulow_test::test]
async fn edit_leaves_send_waiters_and_unknown_commit_credit_alone(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let root = f.root().await;
    let limit = f.state.message_delivery.send_limiter.enforce();
    let sender = (f.org, f.actor);
    let op = intent(&root, "first edit");
    let send_key = (f.org, f.actor, uuid(&op["operation_id"]));
    let limiter::Begin::Leader(mut lead) = limit.begin(send_key, 99).unwrap() else {
        panic!("new Send key");
    };
    lead.charge().unwrap();
    let limiter::Begin::Wait(waiter, true) = limit.begin(send_key, 99).unwrap() else {
        panic!("in-flight Send key");
    };
    let remaining = limit.remaining(sender);
    let first = edited(f.edit(&root, &op).await).await;
    assert_eq!(limit.remaining(sender), remaining - 1);
    assert!(!waiter.has_changed().unwrap());
    lead.executing();
    lead.settle(true, None);

    // A separate Send key with credit must survive an Edit using the same UUID.
    let next = intent(&json!(first.message), "second edit");
    let send_key = (f.org, f.actor, uuid(&next["operation_id"]));
    let limiter::Begin::Leader(mut lead) = limit.begin(send_key, 99).unwrap() else {
        panic!("new Send key");
    };
    lead.charge().unwrap();
    lead.executing();
    lead.settle(true, None);
    let remaining = limit.remaining(sender);
    edited(f.edit(&root, &next).await).await;
    assert_eq!(limit.remaining(sender), remaining - 1);
    while limit.charge(sender).is_ok() {}
    let limiter::Begin::Leader(mut retry) = limit.begin(send_key, 99).unwrap() else {
        panic!("Send with an unknown outcome");
    };
    retry.charge().unwrap();
}
