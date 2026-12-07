use super::*;
use crate::test_support::{Blocked, Count, wait_blocked};

async fn wait_lock(pool: &PgPool, pattern: &str) {
    wait_blocked(
        pool,
        Blocked::LockQuery(pattern),
        Count::AtLeast(1),
        Duration::from_secs(3),
    )
    .await;
}

fn spawn_reaction(
    f: &Fixture,
    channel: Uuid,
    message: Uuid,
    input: Value,
) -> tokio::task::JoinHandle<Response> {
    let (app, token) = (f.app.clone(), f.token.clone());
    tokio::spawn(async move { react(&app, &token, channel, message, &input).await })
}

#[fukulow_test::test]
async fn reaction_distinct_limit_serializes_and_allows_joining_existing_emoji(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let catalog = crate::messages::reactions::ReactionEmojiSet::load_embedded().unwrap();
    let emoji = catalog.iter().take(20).collect::<Vec<_>>();
    // The shipped catalog has 20 entries. A retained historical emoji
    // makes the cap observable without widening the public catalog.
    super::super::reactions::seed_reaction(
        &f.pool,
        f.org,
        f.channel,
        &json!({"id": f.message}),
        f.actor,
        "🌱",
    )
    .await;
    for &value in &emoji[..18] {
        assert!(
            accepted(f.react(&intent(f.actor, value, true)).await)
                .await
                .present
        );
    }
    let (peer, token) = f.new_member().await;
    let first = intent(peer, emoji[18], true);
    let second = intent(peer, emoji[19], true);
    let (a, b) = tokio::join!(
        react(&f.app, &token, f.channel, f.message, &first),
        react(&f.app, &token, f.channel, f.message, &second),
    );
    let (winner, loser) = if a.status() == StatusCode::OK {
        (a, b)
    } else {
        (b, a)
    };
    let winner = accepted(winner).await;
    assert_eq!(winner.reactions.len(), 20);
    error(loser, StatusCode::UNPROCESSABLE_ENTITY, "reaction_limit").await;
    let joined_emoji = emoji[0];
    let mut readers = vec![(peer, token.clone())];
    for _ in 0..5 {
        readers.push(f.new_member().await);
    }
    let mut joins = tokio::task::JoinSet::new();
    let start = std::sync::Arc::new(tokio::sync::Barrier::new(readers.len()));
    for (reader, token) in readers {
        let (app, channel, message, start) = (f.app.clone(), f.channel, f.message, start.clone());
        let input = intent(reader, joined_emoji, true);
        joins.spawn(async move {
            start.wait().await;
            accepted(react(&app, &token, channel, message, &input).await).await
        });
    }
    let mut counts = Vec::new();
    while let Some(result) = joins.join_next().await {
        let joined = result.unwrap();
        assert_eq!(joined.reactions.len(), 20);
        counts.push(
            joined
                .reactions
                .iter()
                .find(|row| row.emoji == joined_emoji)
                .unwrap()
                .count,
        );
    }
    counts.sort_unstable();
    assert_eq!(counts, [2, 3, 4, 5, 6, 7]);
    let snapshot = f.snapshot().await;
    assert_eq!(snapshot["receipts"].as_array().unwrap().len(), 25);
    assert_eq!(snapshot["counter"]["seq"], 27);
    assert_eq!(snapshot["counts"].as_array().unwrap().len(), 20);
    assert_eq!(snapshot["reactions"].as_array().unwrap().len(), 26);

    let removed = accepted(
        react(
            &f.app,
            &token,
            f.channel,
            f.message,
            &intent(peer, emoji[0], false),
        )
        .await,
    )
    .await;
    assert_eq!(
        removed
            .reactions
            .iter()
            .find(|row| row.emoji == emoji[0])
            .unwrap()
            .count,
        6
    );
    assert_eq!(f.snapshot().await["counts"].as_array().unwrap().len(), 20);

    let moved = request(
        &f.app,
        "POST",
        &format!("/api/v1/channels/{}/messages/{}/move", f.channel, f.message),
        &f.token,
        json!({"operation_id":Uuid::new_v4(),"expected_version":1,"topic_name":"Still current"}),
    )
    .await;
    assert_eq!(moved.status(), StatusCode::OK);
    assert_eq!(body(moved).await["move_seq"], 29);
}

#[fukulow_test::test]
async fn reaction_rate_limit_scopes_tokens_and_precedes_writer_admission(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let add = intent(f.actor, "👍", true);
    let pending = intent(f.actor, "😮", true);
    let second_channel = Uuid::new_v4();
    channel(&f.pool, f.org, second_channel, f.actor, false).await;
    let second_message = create(&f.app, &f.token, second_channel).await;
    let before_second = snapshot(&f.pool, f.org, second_channel).await;

    // A refused emoji does not charge. The remaining 19 valid requests are no-ops.
    error(
        f.react(&intent(f.actor, "unknown", true)).await,
        StatusCode::UNPROCESSABLE_ENTITY,
        "emoji_unknown",
    )
    .await;
    assert_eq!(
        accepted(f.react(&add).await).await.operation_event_seq,
        Some(2)
    );
    for _ in 0..19 {
        assert_eq!(
            accepted(f.react(&intent(f.actor, "👍", true)).await)
                .await
                .operation_event_seq,
            None
        );
    }
    let admission = f.state.message_delivery.admission();
    let reserved = (0..CHANNEL_QUEUE_CAP)
        .map(|_| admission.reserve_send(f.org, second_channel).unwrap())
        .collect::<Vec<_>>();
    let response = react(&f.app, &f.token, second_channel, second_message, &pending).await;
    assert_eq!(response.headers()[header::RETRY_AFTER], "1");
    error(
        response,
        StatusCode::TOO_MANY_REQUESTS,
        "reaction_rate_limited",
    )
    .await;
    assert_eq!(
        accepted(f.react(&add).await).await.operation_event_seq,
        Some(2)
    );
    error(
        f.react(&intent(f.actor, "unknown", true)).await,
        StatusCode::UNPROCESSABLE_ENTITY,
        "emoji_unknown",
    )
    .await;
    let limiter = &f.state.message_delivery.reaction_limiter;
    limiter.advance(Duration::from_millis(500));
    let response = react(&f.app, &f.token, second_channel, second_message, &pending).await;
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
    assert_eq!(
        snapshot(&f.pool, f.org, second_channel).await,
        before_second
    );
    drop(reserved);
    let response = react(&f.app, &f.token, second_channel, second_message, &pending).await;
    error(
        response,
        StatusCode::TOO_MANY_REQUESTS,
        "reaction_rate_limited",
    )
    .await;
    limiter.advance(Duration::from_millis(500));
    assert_eq!(
        accepted(react(&f.app, &f.token, second_channel, second_message, &pending).await)
            .await
            .operation_event_seq,
        Some(2)
    );

    let (other, token) = f.new_member().await;
    assert_eq!(
        accepted(
            react(
                &f.app,
                &token,
                f.channel,
                f.message,
                &intent(other, "👍", true)
            )
            .await
        )
        .await
        .reactions[0]
            .count,
        2
    );
    let org = organization(&f.pool).await;
    let token = member(&f.pool, org, f.actor).await;
    let foreign_channel = Uuid::new_v4();
    channel(&f.pool, org, foreign_channel, f.actor, false).await;
    let foreign_message = create(&f.app, &token, foreign_channel).await;
    assert_eq!(
        accepted(
            react(
                &f.app,
                &token,
                foreign_channel,
                foreign_message,
                &intent(f.actor, "👍", true)
            )
            .await
        )
        .await
        .operation_event_seq,
        Some(2)
    );
}

#[fukulow_test::test]
async fn reaction_inflight_duplicate_can_throttle_then_replay_without_charge(pool: PgPool) {
    let f = Fixture::new(pool).await;
    for _ in 0..19 {
        f.state
            .message_delivery
            .reaction_limiter
            .charge((f.org, f.actor))
            .unwrap();
    }
    let add = intent(f.actor, "👍", true);
    let gate = pause_commit(key(&add));
    let winner = spawn_reaction(&f, f.channel, f.message, add.clone());
    gate.entered_within(Duration::from_secs(3)).await;
    let denied = f.react(&add).await;
    assert_eq!(denied.headers()[header::RETRY_AFTER], "1");
    error(
        denied,
        StatusCode::TOO_MANY_REQUESTS,
        "reaction_rate_limited",
    )
    .await;
    gate.release();
    assert_eq!(
        accepted(winner.await.unwrap()).await.operation_event_seq,
        Some(2)
    );
    assert_eq!(
        accepted(f.react(&add).await).await.operation_event_seq,
        Some(2)
    );
    error(
        f.react(&intent(f.actor, "😮", true)).await,
        StatusCode::TOO_MANY_REQUESTS,
        "reaction_rate_limited",
    )
    .await;
}

#[fukulow_test::test]
async fn reaction_cross_channel_move_key_loser_rolls_back(pool: PgPool) {
    let f = Fixture::new(crate::test_support::with_connection_budget(&pool, 10)).await;
    let second = Uuid::new_v4();
    channel(&f.pool, f.org, second, f.actor, false).await;
    let target = create(&f.app, &f.token, second).await;
    let before = snapshot(&f.pool, f.org, second).await;
    let add = intent(f.actor, "👍", true);
    let op = key(&add);
    let gate = pause_commit(op);
    let winner = {
        let (app, token, channel, root) = (f.app.clone(), f.token.clone(), f.channel, f.message);
        tokio::spawn(async move {
            request(
                &app,
                "POST",
                &format!("/api/v1/channels/{channel}/messages/{root}/move"),
                &token,
                json!({"operation_id":op,"expected_version":1,"topic_name":"Winner"}),
            )
            .await
        })
    };
    gate.entered_within(Duration::from_secs(3)).await;
    let loser = spawn_reaction(&f, second, target, add.clone());
    wait_lock(&f.pool, "INSERT INTO operation_receipts%").await;
    assert_eq!(snapshot(&f.pool, f.org, second).await, before);
    gate.release();
    assert_eq!(winner.await.unwrap().status(), StatusCode::OK);
    error(
        loser.await.unwrap(),
        StatusCode::CONFLICT,
        "operation_conflict",
    )
    .await;
    assert_eq!(snapshot(&f.pool, f.org, second).await, before);
    assert_eq!(
        accepted(
            react(
                &f.app,
                &f.token,
                second,
                target,
                &intent(f.actor, "👍", true)
            )
            .await
        )
        .await
        .operation_event_seq,
        Some(2)
    );
}

#[fukulow_test::test]
async fn reaction_log_failure_rolls_back_receipt_counts_version_and_counter(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let before = f.snapshot().await;
    let delivery = &f.state.message_delivery;
    delivery.flush().await;
    let mut queue = delivery.queue(f.org, (f.actor, 0), 8);
    queue.subscribe(f.channel);
    sqlx::raw_sql(
        "CREATE FUNCTION reject_reaction() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'test Reaction rollback'; END $$;
         CREATE TRIGGER reject_reaction BEFORE INSERT ON channel_log
         FOR EACH ROW WHEN (NEW.kind = 'reaction') EXECUTE FUNCTION reject_reaction()",
    )
    .execute(&f.pool)
    .await
    .unwrap();
    let add = intent(f.actor, "👍", true);
    error(
        f.react(&add).await,
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal error",
    )
    .await;
    delivery.flush().await;
    assert!(queue.events.try_recv().is_err());
    assert_eq!(f.snapshot().await, before);
    sqlx::query("DROP TRIGGER reject_reaction ON channel_log")
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(
        accepted(f.react(&add).await).await.operation_event_seq,
        Some(2)
    );
    delivery.flush().await;
    assert_eq!(queue.events.try_recv().unwrap().seq, 2);
}

#[fukulow_test::test]
async fn reaction_publication_follows_commit_and_reauthorizes_then_replay_hydrates(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let private = Uuid::new_v4();
    channel(&f.pool, f.org, private, f.actor, true).await;
    let message = create(&f.app, &f.token, private).await;
    let (revoked, _) = f.new_member().await;
    f.grant(private, revoked).await;
    let (outsider, _) = f.new_member().await;
    let delivery = &f.state.message_delivery;
    delivery.flush().await;
    let mut queues = [(f.actor, 0), (revoked, 0), (outsider, 0), (f.actor, -1)]
        .map(|member| delivery.queue(f.org, member, 8));
    for queue in &mut queues {
        queue.subscribe(private);
    }
    let add = intent(f.actor, "👍", true);
    let before = snapshot(&f.pool, f.org, private).await;
    let commit = pause_commit(key(&add));
    let publish = pause_publication(key(&add));
    let writer = spawn_reaction(&f, private, message, add.clone());
    commit.entered_within(Duration::from_secs(3)).await;
    assert_eq!(snapshot(&f.pool, f.org, private).await, before);
    assert!(
        queues
            .iter_mut()
            .all(|queue| queue.events.try_recv().is_err())
    );
    commit.release();
    publish.entered_within(Duration::from_secs(3)).await;
    assert_eq!(
        accepted(writer.await.unwrap()).await.operation_event_seq,
        Some(2)
    );
    let committed = snapshot(&f.pool, f.org, private).await;
    assert_eq!(committed["counter"]["seq"], 2);
    assert_eq!(committed["log"][0]["event_seq"], 2);
    assert_eq!(committed["counts"][0]["count"], 1);
    assert_eq!(committed["reactions"][0]["emoji"], "👍");
    assert_eq!(committed["messages"][0]["reactions_version"], 2);
    assert_eq!(committed["receipts"][0]["outcome_event_seq"], 2);
    sqlx::query(
        "DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3",
    )
    .bind(f.org)
    .bind(private)
    .bind(revoked)
    .execute(&f.pool)
    .await
    .unwrap();
    publish.release();
    delivery.flush().await;
    let published = queues[0].events.try_recv().unwrap();
    let live: Value = serde_json::from_str(published.frame.as_str()).unwrap();
    assert_eq!(live["kind"], "reaction");
    assert_eq!(live["seq"], 2);
    assert_eq!(live["actor_member_id"], json!(f.actor));
    assert_eq!(live["operation_id"], add["operation_id"]);
    assert_eq!(live["reactions"], json!([{"emoji":"👍","count":1}]));
    assert!(live.get("my_reactions").is_none());
    assert!(
        queues
            .iter_mut()
            .all(|queue| queue.events.try_recv().is_err())
    );

    let no_op = intent(f.actor, "👍", true);
    assert_eq!(
        accepted(react(&f.app, &f.token, private, message, &no_op).await)
            .await
            .operation_event_seq,
        None
    );
    delivery.flush().await;
    assert!(
        queues
            .iter_mut()
            .all(|queue| queue.events.try_recv().is_err())
    );

    let remove = intent(f.actor, "👍", false);
    assert_eq!(
        accepted(react(&f.app, &f.token, private, message, &remove).await)
            .await
            .operation_event_seq,
        Some(3)
    );
    let page = request(
        &f.app,
        "GET",
        &format!("/api/v1/channels/{private}/events?after_seq=1"),
        &f.token,
        Value::Null,
    )
    .await;
    assert_eq!(page.status(), StatusCode::OK);
    let events = body(page).await["events"].clone();
    for page in [
        replay_page(&f.state.pool, f.org, private, 1, 3)
            .await
            .unwrap(),
        authorized_replay_page(&f.state.pool, f.org, (f.actor, 0), private, 1, 3)
            .await
            .unwrap(),
    ] {
        let wire: Vec<_> = page.into_iter().map(ChannelEvent::into_wire).collect();
        assert_eq!(serde_json::to_value(wire).unwrap(), events);
    }
    assert_eq!(events[0]["operation_id"], live["operation_id"]);
    assert_eq!(events[0]["present"], true);
    assert_eq!(events[0]["reactions_version"], 3);
    assert_eq!(events[0]["reactions"], json!([]));
    assert_eq!(events[1]["operation_id"], remove["operation_id"]);
    assert_eq!(events[1]["present"], false);
}

#[fukulow_test::test]
async fn reaction_and_archive_serialize_in_both_orders_with_inflight_retry(pool: PgPool) {
    let f = std::sync::Arc::new(
        Fixture::new(crate::test_support::with_connection_budget(&pool, 10)).await,
    );
    denials::make_owner(&f).await;
    sqlx::raw_sql(
        "CREATE FUNCTION pause_reaction_archive() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN PERFORM pg_advisory_xact_lock(410); RETURN NEW; END $$;
         CREATE TRIGGER pause_reaction_archive BEFORE UPDATE OF archived_at ON channels
         FOR EACH ROW EXECUTE FUNCTION pause_reaction_archive()",
    )
    .execute(&f.pool)
    .await
    .unwrap();

    let mut blocker = f.pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(410)")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let add = intent(f.actor, "👍", true);
    let gate = pause_commit(key(&add));
    let first = spawn_reaction(&f, f.channel, f.message, add.clone());
    gate.entered_within(Duration::from_secs(3)).await;
    let archive = {
        let f = f.clone();
        tokio::spawn(async move { denials::set_archived(&f, true).await })
    };
    wait_lock(&f.pool, "%archived_at%FOR NO KEY UPDATE").await;
    // Hold an independent writer slot so the duplicate misses preflight
    // while COMMIT is pending but takes its Channel lock after archive.
    let other_state = AppState::for_test(f.pool.clone()).await;
    let admission = other_state.message_delivery.admission().clone();
    let slot = admission.acquire(f.org, f.channel, None).await.unwrap();
    let other_app = enabled_app(other_state);
    let duplicate = {
        let (f, add) = (f.clone(), add.clone());
        tokio::spawn(async move { react(&other_app, &f.token, f.channel, f.message, &add).await })
    };
    crate::test_support::eventually(Duration::from_secs(3), || admission.queued_sends() == 1).await;
    gate.release();
    assert_eq!(
        accepted(first.await.unwrap()).await.operation_event_seq,
        Some(2)
    );
    wait_lock(&f.pool, "%UPDATE channels SET archived_at%").await;
    blocker.commit().await.unwrap();
    archive.await.unwrap();
    drop(slot);
    assert_eq!(
        accepted(duplicate.await.unwrap()).await.operation_event_seq,
        Some(2)
    );

    denials::set_archived(&f, false).await;
    let before = f.snapshot().await;
    let mut blocker = f.pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(410)")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let archive = {
        let f = f.clone();
        tokio::spawn(async move { denials::set_archived(&f, true).await })
    };
    wait_lock(&f.pool, "%UPDATE channels SET archived_at%").await;
    let fresh = spawn_reaction(&f, f.channel, f.message, intent(f.actor, "👍", false));
    wait_lock(&f.pool, "%archived_at%FOR SHARE").await;
    blocker.commit().await.unwrap();
    archive.await.unwrap();
    error(
        fresh.await.unwrap(),
        StatusCode::CONFLICT,
        "channel_archived",
    )
    .await;
    assert_eq!(f.snapshot().await, before);
}

#[fukulow_test::test]
async fn saturated_reaction_limiter_returns_503_without_admitting_writer(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let delivery = &f.state.message_delivery;
    let limiter = &delivery.reaction_limiter;
    // Keep all buckets below full so a new Member cannot reclaim one.
    for member in 0..crate::messages::limiter::MAX_BUCKETS {
        limiter
            .charge((f.org, Uuid::from_u128(member as u128)))
            .unwrap();
    }
    let before = f.snapshot().await;
    delivery.flush().await;
    let mut queue = delivery.queue(f.org, (f.actor, 0), 8);
    queue.subscribe(f.channel);
    let add = intent(f.actor, "👍", true);
    let admission = delivery.admission();
    let reserved: Vec<_> = (0..CHANNEL_QUEUE_CAP)
        .map(|_| admission.reserve_send(f.org, f.channel).unwrap())
        .collect();
    let denied = f.react(&add).await;
    assert_eq!(denied.headers()[header::RETRY_AFTER], "1");
    error(
        denied,
        StatusCode::SERVICE_UNAVAILABLE,
        "reaction limiter unavailable",
    )
    .await;
    assert_eq!(f.snapshot().await, before);
    assert_eq!(admission.queued_sends(), CHANNEL_QUEUE_CAP);
    drop(reserved);
    delivery.flush().await;
    assert!(queue.events.try_recv().is_err());

    limiter.advance(Duration::from_millis(500));
    assert_eq!(
        accepted(f.react(&add).await).await.operation_event_seq,
        Some(2)
    );
    delivery.flush().await;
    assert_eq!(queue.events.try_recv().unwrap().seq, 2);
}
