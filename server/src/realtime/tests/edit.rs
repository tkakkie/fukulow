use super::*;

async fn edit(
    app: &Router,
    token: &str,
    channel: Uuid,
    original: &Value,
    replacement: &str,
) -> Value {
    let id = original["id"].as_str().unwrap();
    let response = request(
        app,
        "POST",
        &format!("/api/v1/channels/{channel}/messages/{id}/edit"),
        token,
        json!({"operation_id":Uuid::new_v4(),"expected_version":original["version"],"body":replacement}),
    ).await;
    let status = response.status();
    let result =
        serde_json::from_slice(&to_bytes(response.into_body(), 32 * 1024).await.unwrap()).unwrap();
    assert_eq!(status, StatusCode::OK, "{result}");
    result
}

#[fukulow_test::test]
async fn edit_reauthorizes_live_and_replay(pool: PgPool) {
    let f = fixture(&pool).await;
    sqlx::query("UPDATE users SET role='owner' WHERE organization_id=$1 AND id=$2")
        .bind(f.organization)
        .bind(f.member)
        .execute(&pool)
        .await
        .unwrap();
    let private = channel(&pool, f.organization, f.member, true).await;
    let (reader, token) = member(&pool, f.organization).await;
    sqlx::query(
        "INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)",
    )
    .bind(f.organization)
    .bind(private)
    .bind(reader)
    .execute(&pool)
    .await
    .unwrap();
    let app = crate::app(
        f.state.clone(),
        crate::ServeOptions {
            delete_writes: true,
            ..Default::default()
        },
    );
    let server = Server::start(app.clone()).await;
    let mut owner = server.connect(&f.token).await;
    let mut watched = server.connect(&token).await;
    let mut unwatched = server.connect(&token).await;
    subscribe(&mut owner, private, 0).await;
    subscribe(&mut watched, private, 0).await;
    ready(&mut owner, private, 0).await;
    ready(&mut watched, private, 0).await;
    let activity = &f.state.message_delivery.channel_access.activity;
    assert_eq!(
        super::activity::collect(activity, &mut unwatched).await,
        [json!({"type":"activity_ready"})]
    );
    let original = post(&f, private).await;
    assert_eq!(event(&mut owner).await["message"], original);
    assert_eq!(event(&mut watched).await["message"], original);
    let _ = super::activity::collect(activity, &mut unwatched).await;
    let first = edit(&app, &f.token, private, &original, "first replacement").await;
    let live = event(&mut watched).await;
    assert_eq!(live["kind"], "edit");
    assert_eq!(live["seq"], 2);
    assert_eq!(live["message"]["created_seq"], 1);
    assert_eq!(live["message"]["version"], 2);
    assert_eq!(live["message"]["body"], first["message"]["body"]);
    assert_eq!(live["message"]["edited_at"], first["message"]["edited_at"]);
    assert!(live["message"].get("my_reactions").is_none());
    assert_eq!(event(&mut owner).await, live);
    f.state.message_delivery.flush().await;
    assert!(
        super::activity::collect(activity, &mut unwatched)
            .await
            .is_empty()
    );

    let key = serde_json::from_value(original["client_message_id"].clone()).unwrap();
    let gate = crate::messages::pause_publication(key);
    let second = edit(&app, &f.token, private, &first["message"], "after revoke").await;
    gate.entered().await;
    let grant = format!("/api/v1/channels/{private}/members/{reader}");
    assert_eq!(
        request(&app, "DELETE", &grant, &f.token, Value::Null)
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    super::access_loss::access_lost(&mut watched, private).await;
    let _ = super::activity::collect(activity, &mut unwatched).await;
    gate.release();
    let current = event(&mut owner).await;
    assert_eq!(current["seq"], 3);
    assert_eq!(current["message"]["body"], second["message"]["body"]);
    f.state.message_delivery.flush().await;
    assert!(
        super::activity::collect(activity, &mut unwatched)
            .await
            .is_empty()
    );
    subscribe(&mut watched, private, 1).await;
    denied(&mut watched, private).await;
    let mut unauthorized_replay = server.connect(&token).await;
    subscribe(&mut unauthorized_replay, private, 0).await;
    denied(&mut unauthorized_replay, private).await;

    let mut replay = server.connect(&f.token).await;
    subscribe(&mut replay, private, 0).await;
    for (seq, kind) in [(1, "create"), (2, "edit"), (3, "edit")] {
        let event = event(&mut replay).await;
        assert_eq!(event["seq"], seq);
        assert_eq!(event["kind"], kind);
        assert_eq!(event["message"], current["message"]);
    }
    ready(&mut replay, private, 3).await;
}
