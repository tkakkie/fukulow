use super::*;

#[fukulow_test::test]
async fn delete_topic_list_snapshot_keeps_the_floor_and_summary_consistent(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let mut messages = Vec::new();
    for body in ["first", "middle", "latest"] {
        messages.push(
            sent(
                &f.app,
                &f.token,
                f.channel,
                json!({"client_message_id":Uuid::new_v4(),"body":body,"topic_name":"Snapshot"}),
            )
            .await,
        );
    }
    let generation = uuid(&messages[0]["history_generation"]);
    let path = format!("/api/v1/channels/{}/topics", f.channel);
    // Delete an older Message, the latest with a survivor, then the sole survivor.
    let mut page = read(&f, &f.token, &path).await;
    let mut floor = 0;
    assert_summary(&page, generation, 3, 3, Some(&messages[2]));
    for (target, count, last, watermark) in [
        (&messages[0], 2, Some(&messages[2]), 3),
        (&messages[2], 1, Some(&messages[1]), 4),
        (&messages[1], 0, None, 5),
    ] {
        let fixed = format!("{path}?as_of_seq={watermark}&history_generation={generation}");
        let before = f.snapshot().await;
        assert_eq!(before["counter"][0]["mutation_seq"], floor);

        let op = intent(target);
        let mut pending = ambiguous_commit(uuid(&op["operation_id"]));
        assert_error(
            f.delete(target, &op).await,
            StatusCode::INTERNAL_SERVER_ERROR,
        )
        .await;
        let tx = pending.try_recv().unwrap();
        assert_eq!(f.snapshot().await, before, "uncommitted Delete");
        tx.rollback().await.unwrap();
        assert_eq!(f.snapshot().await, before, "rolled-back Delete");
        assert_eq!(read(&f, &f.token, &fixed).await, page);

        let snapshot = history::pause_page_snapshot(f.channel);
        let reader = {
            let (app, token, fixed) = (f.app.clone(), f.token.clone(), fixed.clone());
            tokio::spawn(async move { request(&app, "GET", &fixed, &token, Value::Null).await })
        };
        snapshot.entered().await;

        let commit = pause_commit(uuid(&op["operation_id"]));
        let writer = {
            let (app, token, channel, id) = (
                f.app.clone(),
                f.token.clone(),
                f.channel,
                uuid(&target["id"]),
            );
            tokio::spawn(async move { delete(&app, &token, channel, id, op).await })
        };
        commit.entered().await;
        assert_eq!(f.snapshot().await, before, "Delete paused before COMMIT");
        commit.release();
        floor = watermark + 1;
        assert_eq!(deleted(writer.await.unwrap()).await.outcome_version, floor);

        let after = f.snapshot().await;
        assert_eq!(after["counter"][0]["mutation_seq"], floor);
        assert_eq!(after["topics"][0]["id"], messages[0]["topic_id"]);
        assert_eq!(after["topics"][0]["message_count"], count);
        assert_eq!(
            after["topics"][0]["last_seq"],
            last.map_or(Value::Null, |message| message["created_seq"].clone())
        );

        snapshot.release();
        let response = reader.await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(body(response).await, page, "pinned /topics snapshot");

        let expired = request(&f.app, "GET", &fixed, &f.token, Value::Null).await;
        assert_eq!(expired.status(), StatusCode::CONFLICT);
        assert_eq!(body(expired).await, json!({"error":"snapshot_expired"}));
        page = read(&f, &f.token, &path).await;
        assert_summary(&page, generation, floor, count, last);
    }
}

fn assert_summary(
    page: &Value,
    generation: Uuid,
    watermark: i64,
    count: i64,
    last: Option<&Value>,
) {
    assert_eq!(page["history_generation"], json!(generation));
    assert_eq!(page["as_of_seq"], watermark);
    assert_eq!(page["observed_seq"], watermark);
    let topics = page["topics"].as_array().unwrap();
    if let Some(last) = last {
        assert_eq!(topics.len(), 1);
        let topic = &topics[0];
        assert_eq!(topic["id"], last["topic_id"]);
        assert_eq!(topic["message_count"], count);
        assert_eq!(topic["last_seq"], last["created_seq"]);
        let latest = &topic["latest_message"];
        assert_eq!(latest["id"], last["id"]);
        assert_eq!(latest["created_seq"], last["created_seq"]);
        assert_eq!(latest["version"], last["version"]);
        assert_eq!(latest["body"], last["body"]);
        assert_eq!(latest["deleted"], false);
    } else {
        assert!(topics.is_empty());
    }
}
