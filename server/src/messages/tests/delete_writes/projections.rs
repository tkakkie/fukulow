use super::*;

#[fukulow_test::test]
async fn delete_expires_topic_and_chain_continuations_but_fresh_pages_omit_deleted_replies(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    let root = sent(
        &f.app,
        &f.token,
        f.channel,
        json!({
            "client_message_id":Uuid::new_v4(), "body":"Topic root","topic_name":"Deletion"
        }),
    )
    .await;
    let mut replies = Vec::new();
    for _ in 0..3 {
        replies.push(
            sent(
                &f.app,
                &f.token,
                f.channel,
                json!({
                    "client_message_id":Uuid::new_v4(), "body":"Reply","reply_to":root["id"]
                }),
            )
            .await,
        );
    }
    let base = format!("/api/v1/channels/{}", f.channel);
    let topic = format!("{base}/topics/{}/messages", uuid(&root["topic_id"]));
    let chain = format!("{base}/messages/{}/chain", uuid(&root["id"]));
    for base in [&topic, &chain] {
        let path = format!("{base}?as_of_seq=4&after_seq=1&limit=1");
        let page = read(&f, &f.token, &path).await;
        assert_eq!(page["messages"][0]["id"], replies[0]["id"]);
        assert_eq!(page["has_more"], true);
    }
    deleted(f.delete(&replies[0], &intent(&replies[0])).await).await;
    for base in [&topic, &chain] {
        let old = format!("{base}?as_of_seq=4&after_seq=1&limit=1");
        error(
            request(&f.app, "GET", &old, &f.token, Value::Null).await,
            StatusCode::CONFLICT,
            "snapshot_expired",
        )
        .await;
        let fresh = format!("{base}?as_of_seq=5&after_seq=1&limit=1");
        let page = read(&f, &f.token, &fresh).await;
        assert_eq!(page["messages"][0]["id"], replies[1]["id"]);
        assert_eq!(page["has_more"], true);
    }
}

#[fukulow_test::test]
async fn delete_pages_skip_tombstones_but_raw_history_replay_and_chain_root_cover_them(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    let root = f.root().await;
    let root_id = uuid(&root["id"]);
    let mut children = Vec::new();
    for _ in 0..5 {
        children.push(
            sent(
                &f.app,
                &f.token,
                f.channel,
                json!({
                    "body":"a descendant", "client_message_id":Uuid::new_v4(), "reply_to":root_id
                }),
            )
            .await,
        );
    }
    let base = format!("/api/v1/channels/{}", f.channel);
    let active = format!("{base}/timeline?before_position=3&limit=2&as_of_seq=6");
    let w = read(&f, &f.token, &active).await["as_of_seq"]
        .as_i64()
        .unwrap();
    let snapshot = history::pause_page_snapshot(f.channel);
    let in_flight = {
        let (app, token, path) = (f.app.clone(), f.token.clone(), active.clone());
        tokio::spawn(async move { request(&app, "GET", &path, &token, Value::Null).await })
    };
    snapshot.entered().await;
    for target in [&root, &children[0], &children[1], &children[2]] {
        deleted(f.delete(target, &intent(target)).await).await;
    }
    snapshot.release();
    let old = body(in_flight.await.unwrap()).await;
    assert_eq!(old["as_of_seq"], w);
    assert_eq!(old["items"][0]["message"]["id"], root["id"]);
    assert_eq!(old["items"][0]["message"]["deleted"], false);
    error(
        request(&f.app, "GET", &active, &f.token, Value::Null).await,
        StatusCode::CONFLICT,
        "snapshot_expired",
    )
    .await;

    let timeline = read(&f, &f.token, &format!("{base}/timeline?limit=1")).await;
    assert_eq!(timeline["items"][0]["message"]["id"], children[4]["id"]);
    assert_eq!(timeline["has_more"], true);
    let timeline_w = timeline["as_of_seq"].as_i64().unwrap();
    f.root().await;
    let last = read(
        &f,
        &f.token,
        &format!("{base}/timeline?before_position=6&limit=1&as_of_seq={timeline_w}"),
    )
    .await;
    assert_eq!(last["items"][0]["message"]["id"], children[3]["id"]);
    assert_eq!(last["has_more"], false);

    let anchor = uuid(&children[0]["id"]);
    let chain = read(
        &f,
        &f.token,
        &format!("{base}/messages/{anchor}/chain?limit=2"),
    )
    .await;
    assert_eq!(chain["root_id"], json!(root_id));
    assert_eq!(chain["chain_version"], 10);
    assert_eq!(chain["messages"][0]["id"], json!(root_id));
    assert_eq!(chain["messages"][0]["deleted"], true);
    assert_eq!(chain["messages"][1]["id"], children[3]["id"]);
    assert_eq!(chain["has_more"], true);
    let last_chain = read(
        &f,
        &f.token,
        &format!("{base}/messages/{anchor}/chain?limit=2&after_seq=5"),
    )
    .await;
    assert_eq!(last_chain["messages"].as_array().unwrap().len(), 1);
    assert_eq!(last_chain["messages"][0]["id"], children[4]["id"]);
    assert_eq!(last_chain["has_more"], false);
    let raw = read(&f, &f.token, &format!("{base}/messages?after_seq=0")).await;
    assert_eq!(raw["messages"].as_array().unwrap().len(), 7);
    assert_eq!(raw["messages"][1]["deleted"], true);
    let replay = read(&f, &f.token, &format!("{base}/events?after_seq=0")).await;
    let events = replay["events"].as_array().unwrap();
    for (offset, value) in events.iter().enumerate() {
        assert_eq!(value["seq"], offset + 1);
    }
    assert_eq!(events[0]["message"]["deleted"], true);
    assert_eq!(events[6]["kind"], "delete");
    assert_eq!(events[6]["message"], events[0]["message"]);
    let counts = request(
        &f.app,
        "POST",
        &format!("{base}/reply-counts"),
        &f.token,
        json!({"ids":[root_id,anchor]}),
    )
    .await;
    assert_eq!(counts.status(), StatusCode::OK);
    let counts = body(counts).await;
    assert_eq!(counts["counts"].as_array().unwrap().len(), 2);
    assert!(
        counts["counts"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["reply_count"] == 2)
    );
}

#[fukulow_test::test]
async fn delete_repairs_topic_count_latest_excerpt_and_unread_without_moving_read_positions(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    let (reader, token) = f.member().await;
    let (already_read, read_token) = f.member().await;
    let mut messages = Vec::new();
    for n in 0..4 {
        messages.push(
            sent(
                &f.app,
                &f.token,
                f.channel,
                json!({
                    "client_message_id":Uuid::new_v4(),"topic_name":"Count",
                    "body":format!("excerpt {n} @{{member:{reader}}} @{{member:{already_read}}}")
                }),
            )
            .await,
        );
    }
    let topic = uuid(&messages[0]["topic_id"]);
    let path = format!("/api/v1/channels/{}/topics/{topic}", f.channel);
    let initial = read(&f, &token, &path).await;
    assert_eq!(initial["topic"]["message_count"], 4);
    assert_eq!(initial["topic"]["unread_count"], 4);
    assert_eq!(initial["topic"]["mention_unread_count"], 4);
    let marked = request(
        &f.app,
        "PUT",
        &format!("{path}/read"),
        &read_token,
        json!({"read_seq":4}),
    )
    .await;
    assert_eq!(marked.status(), StatusCode::OK, "{}", body(marked).await);
    let positions = f.snapshot().await;
    for n in [3, 1] {
        deleted(f.delete(&messages[n], &intent(&messages[n])).await).await;
    }
    let current = read(&f, &token, &path).await;
    assert_eq!(current["topic"]["message_count"], 2);
    assert_eq!(current["topic"]["unread_count"], 2);
    assert_eq!(current["topic"]["mention_unread_count"], 2);
    assert_eq!(current["topic"]["last_seq"], 3);
    assert_eq!(current["topic"]["latest_message"]["id"], messages[2]["id"]);
    assert!(
        current["topic"]["latest_message"]["body"]
            .as_str()
            .unwrap()
            .starts_with("excerpt 2")
    );
    let marked = read(&f, &read_token, &path).await;
    assert_eq!(marked["topic"]["unread_count"], 0);
    assert_eq!(marked["topic"]["mention_unread_count"], 0);
    assert_eq!(marked["topic"]["read_seq"], 4);

    let page = read(&f, &token, &format!("{path}/messages?limit=1&after_seq=0")).await;
    assert_eq!(page["messages"][0]["id"], messages[0]["id"]);
    assert_eq!(page["has_more"], true);
    let page = read(&f, &token, &format!("{path}/messages?limit=1&after_seq=1")).await;
    assert_eq!(page["messages"][0]["id"], messages[2]["id"]);
    assert_eq!(page["has_more"], false);
    let channel_list = read(&f, &token, "/api/v1/channels").await;
    assert_eq!(channel_list["channels"][0]["unread_count"], 2);
    assert_eq!(channel_list["channels"][0]["mention_unread_count"], 2);
    for n in [0, 2] {
        deleted(f.delete(&messages[n], &intent(&messages[n])).await).await;
    }
    error(
        request(&f.app, "GET", &path, &token, Value::Null).await,
        StatusCode::NOT_FOUND,
        "topic_not_found",
    )
    .await;
    let remaining = read(&f, &token, &format!("{path}/messages?limit=1")).await;
    assert_eq!(remaining["messages"], json!([]));
    assert_eq!(remaining["has_more"], false);
    let list = read(
        &f,
        &token,
        &format!("/api/v1/channels/{}/topics", f.channel),
    )
    .await;
    assert_eq!(list["topics"], json!([]));
    let channel_list = read(&f, &token, "/api/v1/channels").await;
    assert_eq!(channel_list["channels"][0]["unread_count"], 0);
    assert_eq!(channel_list["channels"][0]["mention_unread_count"], 0);
    let final_state = f.snapshot().await;
    assert_eq!(final_state["topics"][0]["id"], json!(topic));
    assert_eq!(final_state["topics"][0]["message_count"], 0);
    assert_eq!(final_state["channel_reads"], positions["channel_reads"]);
    assert_eq!(final_state["topic_reads"], positions["topic_reads"]);
}

#[fukulow_test::test]
async fn delete_search_removes_keyed_terms_and_search_never_returns_tombstone_with_leftovers(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    let other_org = organization(&f.pool).await;
    let foreign = Uuid::new_v4();
    let other_token = member(&f.pool, other_org, foreign).await;
    channel(&f.pool, other_org, f.channel, foreign, false).await;
    let foreign_message = sent(
        &f.app,
        &other_token,
        f.channel,
        input(Uuid::new_v4(), "secret sentinel"),
    )
    .await;
    let clean = f.root().await;
    let keep = f.root().await;
    let target = sent(
        &f.app,
        &f.token,
        f.channel,
        input(Uuid::new_v4(), "secret sentinel"),
    )
    .await;
    let id = uuid(&target["id"]);
    let existing = f.snapshot().await;
    let foreign_before = snapshot(&f.pool, other_org).await;
    deleted(f.delete(&clean, &intent(&clean)).await).await;
    let rows = f.snapshot().await["terms"].as_array().unwrap().clone();
    assert_eq!(
        rows,
        existing["terms"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| row["message_id"] != clean["id"])
            .cloned()
            .collect::<Vec<_>>()
    );

    let probe = format!(
        "/api/v1/orgs/{}/search?q=secret&channel_id={}",
        f.org, f.channel
    );
    assert_eq!(
        read(&f, &f.token, &probe).await["hits"][0]["message"]["id"],
        target["id"]
    );
    sqlx::query("DELETE FROM message_search_terms WHERE organization_id=$1 AND channel_id=$2 AND message_id=$3 AND term='se'")
        .bind(f.org).bind(f.channel).bind(id).execute(&f.pool).await.unwrap();
    // A wrong term survives the keyed cleanup. Reinsert genuine terms after Delete
    // to prove candidate hydration suppresses that tombstone as well.
    sqlx::query("INSERT INTO message_search_terms (organization_id,channel_id,term,created_at,message_id)
        SELECT organization_id,channel_id,'zz',created_at,id FROM messages WHERE organization_id=$1 AND id=$2")
        .bind(f.org).bind(id).execute(&f.pool).await.unwrap();
    let correct_rows = sqlx::query_scalar::<_, String>("SELECT term FROM message_search_terms WHERE organization_id=$1 AND channel_id=$2 AND message_id=$3 AND term<>'zz'")
        .bind(f.org).bind(f.channel).bind(id).fetch_all(&f.pool).await.unwrap();
    deleted(f.delete(&target, &intent(&target)).await).await;
    let rows = f.snapshot().await["terms"].as_array().unwrap().clone();
    assert_eq!(
        rows.iter()
            .filter(|row| row["message_id"] == target["id"])
            .map(|row| row["term"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["zz"]
    );
    assert!(rows.iter().any(|row| row["message_id"] == keep["id"]));
    sqlx::query("INSERT INTO message_search_terms (organization_id,channel_id,term,created_at,message_id)
        SELECT organization_id,channel_id,unnest($3::text[]),created_at,id FROM messages WHERE organization_id=$1 AND id=$2")
        .bind(f.org).bind(id).bind(correct_rows).execute(&f.pool).await.unwrap();
    assert_eq!(read(&f, &f.token, &probe).await["hits"], json!([]));
    assert_eq!(snapshot(&f.pool, other_org).await, foreign_before);
    let probe = format!(
        "/api/v1/orgs/{other_org}/search?q=secret&channel_id={}",
        f.channel
    );
    assert_eq!(
        read(&f, &other_token, &probe).await["hits"][0]["message"]["id"],
        foreign_message["id"]
    );
}
