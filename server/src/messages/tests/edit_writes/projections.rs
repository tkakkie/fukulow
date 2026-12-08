use super::*;

#[fukulow_test::test]
async fn edit_keeps_topic_chain_mentions_unread_and_reactions_while_refreshing_latest_message(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    let (accepted, reader) = f.member().await;
    let (added, added_token) = f.member().await;
    let root = sent(
        &f.app,
        &f.token,
        f.channel,
        json!({
            "client_message_id":Uuid::new_v4(),"topic_name":"Original","body":"root"
        }),
    )
    .await;
    let reply = sent(
        &f.app,
        &f.token,
        f.channel,
        json!({
            "client_message_id":Uuid::new_v4(),"reply_to":root["id"],
            "body":format!("old excerpt @{{member:{accepted}}}")
        }),
    )
    .await;
    let id = uuid(&reply["id"]);
    let topic = uuid(&reply["topic_id"]);
    let base = format!("/api/v1/channels/{}", f.channel);
    let response = request(
        &f.app,
        "POST",
        &format!("{base}/messages/{id}/reactions"),
        &f.token,
        json!({"operation_id":Uuid::new_v4(),"member_id":f.actor,"emoji":"👍","present":true}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let topic_path = format!("{base}/topics/{topic}");
    let before_a = f.read(&reader, &topic_path).await;
    let before_b = f.read(&added_token, &topic_path).await;
    let before_channel_a = f.read(&reader, "/api/v1/channels").await;
    let before_channel_b = f.read(&added_token, "/api/v1/channels").await;
    assert_eq!(before_a["topic"]["unread_count"], 2);
    assert_eq!(before_a["topic"]["mention_unread_count"], 1);
    assert_eq!(before_b["topic"]["mention_unread_count"], 0);
    let before = f.snapshot().await;

    let new = format!("new excerpt @{{member:{added}}}");
    let edited_reply = edited(f.edit(&reply, &intent(&reply, &new)).await).await;
    assert_eq!(edited_reply.message.body.as_deref(), Some(new.as_str()));
    let timestamp = edited_reply.message.edited_at.clone().unwrap();
    let edited_message = json!(edited_reply.message);
    for field in [
        "id",
        "channel_id",
        "topic_id",
        "reply_to",
        "reply_root_id",
        "created_seq",
        "created_at",
        "sender",
        "mentions",
    ] {
        assert_eq!(edited_message[field], reply[field], "{field}");
    }
    assert_eq!(
        edited_message["reactions"],
        json!([{"emoji":"👍","count":1}])
    );
    assert_eq!(edited_message["my_reactions"], json!(["👍"]));
    let after = f.snapshot().await;
    for unchanged in ["topics", "mentions", "counts", "reactions"] {
        assert_eq!(after[unchanged], before[unchanged], "{unchanged}");
    }

    for (token, before_topic, before_channel) in [
        (&reader, before_a, before_channel_a),
        (&added_token, before_b, before_channel_b),
    ] {
        let after_topic = f.read(token, &topic_path).await;
        for field in [
            "message_count",
            "first_seq",
            "last_seq",
            "read_seq",
            "unread_count",
            "mention_unread_count",
        ] {
            assert_eq!(
                after_topic["topic"][field], before_topic["topic"][field],
                "{field}"
            );
        }
        assert_eq!(after_topic["topic"]["latest_message"]["body"], new);
        assert_eq!(
            after_topic["topic"]["latest_message"]["edited_at"],
            timestamp
        );
        let after_channel = f.read(token, "/api/v1/channels").await;
        for field in [
            "read_seq",
            "main_unread_count",
            "unread_count",
            "main_mention_unread_count",
            "mention_unread_count",
        ] {
            assert_eq!(
                after_channel["channels"][0][field], before_channel["channels"][0][field],
                "{field}"
            );
        }
    }

    let no_op = edited(f.edit(&reply, &intent(&edited_message, &new)).await).await;
    assert_eq!(no_op.message.edited_at.as_deref(), Some(timestamp.as_str()));
    assert_eq!(no_op.outcome_version, edited_reply.outcome_version);
    let moved = request(
        &f.app, "POST", &format!("{base}/messages/{id}/move"), &f.token,
        json!({"operation_id":Uuid::new_v4(),"expected_version":edited_reply.outcome_version,"topic_name":"Destination"}),
    ).await;
    let status = moved.status();
    let moved = body(moved).await;
    assert_eq!(status, StatusCode::OK, "{moved}");
    let page = f
        .read(
            &f.token,
            &format!("{base}/topics/{}/messages", uuid(&moved["topic_id"])),
        )
        .await;
    assert_eq!(page["messages"][1]["body"], new);
    assert_eq!(page["messages"][1]["edited_at"], timestamp);
    assert_eq!(page["messages"][1]["created_seq"], reply["created_seq"]);
    assert_eq!(page["messages"][1]["version"], moved["chain_version"]);
}

#[fukulow_test::test]
async fn edit_preserves_preopened_snapshot_and_expires_fixed_history_topic_chain_and_timeline(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    let root = sent(
        &f.app,
        &f.token,
        f.channel,
        json!({
            "client_message_id":Uuid::new_v4(),"topic_name":"Pages","body":"original body"
        }),
    )
    .await;
    let id = uuid(&root["id"]);
    let topic = uuid(&root["topic_id"]);
    let base = format!("/api/v1/channels/{}", f.channel);
    let paths = [
        format!("{base}/messages"),
        format!("{base}/timeline"),
        format!("{base}/topics"),
        format!("{base}/topics/{topic}/messages"),
        format!("{base}/messages/{id}/chain"),
    ];
    let gate = history::pause_page_snapshot(f.channel);
    let app = f.app.clone();
    let token = f.token.clone();
    let path = format!("{}?as_of_seq=1", paths[0]);
    let pending =
        tokio::spawn(async move { request(&app, "GET", &path, &token, Value::Null).await });
    gate.entered().await;
    let changed = edited(f.edit(&root, &intent(&root, "current body")).await).await;
    gate.release();
    let old = pending.await.unwrap();
    assert_eq!(old.status(), StatusCode::OK);
    let old = body(old).await;
    assert_eq!(old["as_of_seq"], 1);
    assert_eq!(old["messages"][0]["body"], "original body");
    assert_eq!(changed.outcome_version, 2);

    for path in paths {
        error(
            request(
                &f.app,
                "GET",
                &format!("{path}?as_of_seq=1"),
                &f.token,
                Value::Null,
            )
            .await,
            StatusCode::CONFLICT,
            "snapshot_expired",
        )
        .await;
        let current = f.read(&f.token, &format!("{path}?as_of_seq=2")).await;
        assert_eq!(current["as_of_seq"], 2, "{path}: {current}");
        assert!(
            current.to_string().contains("current body"),
            "{path}: {current}"
        );
    }
}

async fn hits(f: &Fixture, org: Uuid, token: &str, q: &str) -> Vec<Value> {
    f.read(token, &format!("/api/v1/orgs/{org}/search?q={q}"))
        .await["hits"]
        .as_array()
        .unwrap()
        .clone()
}

#[fukulow_test::test]
async fn edit_search_finds_new_and_shared_terms_and_excludes_old_terms_at_body_limit(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let root = f.root().await;
    let foreign = organization(&f.pool).await;
    let actor = Uuid::new_v4();
    let token = member(&f.pool, foreign, actor).await;
    channel(&f.pool, foreign, f.channel, actor, false).await;
    let other = f.post(&token, f.channel, "oldneedle shared").await;
    let foreign_before = snapshot(&f.pool, foreign).await;

    assert_eq!(
        hits(&f, f.org, &f.token, "oldneedle").await[0]["message"]["id"],
        root["id"]
    );
    assert!(hits(&f, f.org, &f.token, "newneedle").await.is_empty());
    let suffix = " newneedle shared";
    let body = format!("{}{suffix}", "\u{1}".repeat(4000 - suffix.len()));
    assert_eq!(body.chars().count(), 4000);
    // Each control scalar takes six bytes in JSON, exercising the send-sized extractor limit.
    let op = intent(&root, &body);
    let hold = pause_commit(uuid(&op["operation_id"]));
    let editing = spawn_edit(&f.app, &f.token, f.channel, &root, op);
    hold.entered().await;
    let in_flight_old = hits(&f, f.org, &f.token, "oldneedle").await;
    let in_flight_new = hits(&f, f.org, &f.token, "newneedle").await;
    hold.release();
    assert_eq!(in_flight_old[0]["message"]["version"], root["version"]);
    assert!(in_flight_new.is_empty());
    let updated = edited(editing.await.unwrap()).await;
    assert!(hits(&f, f.org, &f.token, "oldneedle").await.is_empty());
    for term in ["newneedle", "shared"] {
        let matches = hits(&f, f.org, &f.token, term).await;
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0]["message"]["id"], root["id"]);
        assert_eq!(matches[0]["message"]["body"], body);
        assert_eq!(matches[0]["message"]["version"], updated.outcome_version);
    }
    assert_eq!(
        hits(&f, foreign, &token, "oldneedle").await[0]["message"]["id"],
        other["id"]
    );
    assert!(hits(&f, foreign, &token, "newneedle").await.is_empty());
    assert_eq!(snapshot(&f.pool, foreign).await, foreign_before);
}

#[fukulow_test::test]
async fn edit_missing_removed_search_term_rolls_back_until_repaired(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let root = f.root().await;
    let id = uuid(&root["id"]);
    let removed = sqlx::query("DELETE FROM message_search_terms WHERE organization_id=$1 AND channel_id=$2 AND message_id=$3 AND term='old'")
        .bind(f.org).bind(f.channel).bind(id).execute(&f.pool).await.unwrap();
    assert_eq!(removed.rows_affected(), 1);
    let before = f.snapshot().await;
    let mut queue = f.queue(f.channel).await;
    let op = intent(&root, "newneedle shared");
    let limit = f.state.message_delivery.send_limiter.enforce();
    limit.charge((f.org, f.actor)).unwrap();
    let initial = limit.remaining((f.org, f.actor));
    error(
        f.edit(&root, &op).await,
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal error",
    )
    .await;
    assert_eq!(limit.remaining((f.org, f.actor)), initial - 1);
    assert_eq!(f.snapshot().await, before);
    f.assert_quiet(&mut queue).await;
    sqlx::query("INSERT INTO message_search_terms (organization_id,channel_id,term,created_at,message_id)
        SELECT organization_id,channel_id,'old',created_at,id FROM messages WHERE organization_id=$1 AND channel_id=$2 AND id=$3")
        .bind(f.org).bind(f.channel).bind(id).execute(&f.pool).await.unwrap();
    assert_eq!(edited(f.edit(&root, &op).await).await.outcome_version, 2);
    assert_eq!(hits(&f, f.org, &f.token, "newneedle").await.len(), 1);
}

#[fukulow_test::test]
async fn edit_leftover_added_search_term_rolls_back_until_removed(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let root = sent(
        &f.app,
        &f.token,
        f.channel,
        json!({"client_message_id":Uuid::new_v4(),"topic_name":"Search","body":"oldneedle shared"}),
    )
    .await;
    let id = uuid(&root["id"]);
    let clean = f.snapshot().await;
    let inserted = sqlx::query("INSERT INTO message_search_terms (organization_id,channel_id,term,created_at,message_id)
        SELECT organization_id,channel_id,'new',created_at,id FROM messages WHERE organization_id=$1 AND channel_id=$2 AND id=$3")
        .bind(f.org).bind(f.channel).bind(id).execute(&f.pool).await.unwrap();
    assert_eq!(inserted.rows_affected(), 1);
    let before = f.snapshot().await;
    let mut queue = f.queue(f.channel).await;
    let op = intent(&root, "newneedle shared");
    let limit = f.state.message_delivery.send_limiter.enforce();
    let sender = (f.org, f.actor);
    let remaining = limit.remaining(sender);

    error(
        f.edit(&root, &op).await,
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal error",
    )
    .await;
    assert_eq!(limit.remaining(sender), remaining - 1);
    assert_eq!(f.snapshot().await, before);
    f.assert_quiet(&mut queue).await;

    let removed = sqlx::query("DELETE FROM message_search_terms WHERE organization_id=$1 AND channel_id=$2 AND message_id=$3 AND term='new'")
        .bind(f.org).bind(f.channel).bind(id).execute(&f.pool).await.unwrap();
    assert_eq!(removed.rows_affected(), 1);
    assert_eq!(f.snapshot().await, clean);
    let updated = edited(f.edit(&root, &op).await).await;
    assert_eq!(updated.outcome_version, 2);
    assert_eq!(limit.remaining(sender), remaining - 2);
    f.state.message_delivery.flush().await;
    assert_eq!(queue.events.try_recv().unwrap().seq, 2);
    f.assert_quiet(&mut queue).await;
    assert!(hits(&f, f.org, &f.token, "oldneedle").await.is_empty());
    let found = hits(&f, f.org, &f.token, "newneedle").await;
    assert_eq!(found.len(), 1);
    assert_eq!(found[0]["message"]["id"], root["id"]);
    assert_eq!(found[0]["message"]["version"], updated.outcome_version);
}
