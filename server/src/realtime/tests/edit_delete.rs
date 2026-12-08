use super::*;

#[fukulow_test::test]
async fn edit_and_delete_gap_fill_and_replay_respect_private_and_foreign_channel_denials(
    pool: PgPool,
) {
    let f = fixture(&pool).await;
    let private = channel(&pool, f.organization, f.member, true).await;
    let (_, nonmember) = member(&pool, f.organization).await;
    let other_org = organization(&pool).await;
    let (_, outsider) = member(&pool, other_org).await;
    let mut allowed = f.server.connect(&f.token).await;
    subscribe(&mut allowed, private, 0).await;
    ready(&mut allowed, private, 0).await;
    let mut denied_sockets = Vec::new();
    for token in [&nonmember, &outsider] {
        let mut socket = f.server.connect(token).await;
        subscribe(&mut socket, private, 0).await;
        denied(&mut socket, private).await;
        denied_sockets.push(socket);
    }
    let first = post(&f, private).await;
    assert_eq!(event(&mut allowed).await["message"], first);

    let id: Uuid = serde_json::from_value(first["id"].clone()).unwrap();
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO channel_log (organization_id,channel_id,event_seq,kind,message_id,sender,operation_id)
         VALUES ($1,$2,2,'edit',$3,$4,gen_random_uuid()), ($1,$2,3,'delete',$3,$4,gen_random_uuid())",
    ).bind(f.organization).bind(private).bind(id).bind(f.member).execute(&mut *tx).await.unwrap();
    sqlx::query("UPDATE messages SET deleted=true,version=3 WHERE organization_id=$1 AND id=$2")
        .bind(f.organization)
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE channel_message_sequences SET seq=3,mutation_seq=3 WHERE organization_id=$1 AND channel_id=$2")
        .bind(f.organization).bind(private).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();

    // The next send exposes a gap in the process-local publication cursor.
    let next = post(&f, private).await;
    let edit = event(&mut allowed).await;
    let delete = event(&mut allowed).await;
    assert_eq!(
        (edit["seq"].as_i64(), edit["kind"].as_str()),
        (Some(2), Some("edit"))
    );
    assert_eq!(
        (delete["seq"].as_i64(), delete["kind"].as_str()),
        (Some(3), Some("delete"))
    );
    assert_eq!(edit["message"], delete["message"]);
    assert_eq!(delete["message"]["id"], json!(id));
    assert_eq!(delete["message"]["deleted"], true);
    for field in ["body", "mentions", "edited_at"] {
        assert!(delete["message"].get(field).is_none());
    }
    assert_eq!(event(&mut allowed).await["message"], next);
    f.state.message_delivery.flush().await;
    for socket in &mut denied_sockets {
        silent(socket).await;
        subscribe(socket, private, 1).await;
        denied(socket, private).await;
    }
    let mut replay = f.server.connect(&f.token).await;
    subscribe(&mut replay, private, 1).await;
    assert_eq!(event(&mut replay).await, edit);
    assert_eq!(event(&mut replay).await, delete);
    assert_eq!(event(&mut replay).await["message"], next);
    ready(&mut replay, private, 4).await;
}

#[fukulow_test::test]
async fn delete_delivers_tombstones_and_unwatched_activity_only_with_current_access(pool: PgPool) {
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
    let delete = |message: &Value| {
        format!(
            "/api/v1/channels/{private}/messages/{}/delete",
            message["id"].as_str().unwrap()
        )
    };
    let activity = &f.state.message_delivery.channel_access.activity;
    let first = post(&f, private).await;
    assert_eq!(event(&mut owner).await["message"], first);
    assert_eq!(event(&mut watched).await["message"], first);
    let _ = super::activity::collect(activity, &mut unwatched).await;
    let response = request(
        &app,
        "POST",
        &delete(&first),
        &f.token,
        json!({"operation_id":Uuid::new_v4(),"expected_version":1}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let live = event(&mut watched).await;
    assert_eq!(live["kind"], "delete");
    assert_eq!(live["seq"], 2);
    assert_eq!(live["message"]["deleted"], true);
    assert!(live["message"].get("body").is_none());
    assert_eq!(event(&mut owner).await, live);
    assert_eq!(
        super::activity::collect(activity, &mut unwatched).await,
        [json!({"type":"channel_activity","channel_id":private,"seq":2})]
    );

    let second = post(&f, private).await;
    event(&mut owner).await;
    event(&mut watched).await;
    let _ = super::activity::collect(activity, &mut unwatched).await;
    let grant = format!("/api/v1/channels/{private}/members/{reader}");
    assert_eq!(
        request(&app, "DELETE", &grant, &f.token, Value::Null)
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    super::access_loss::access_lost(&mut watched, private).await;
    let _ = super::activity::collect(activity, &mut unwatched).await;
    let response = request(
        &app,
        "POST",
        &delete(&second),
        &f.token,
        json!({"operation_id":Uuid::new_v4(),"expected_version":3}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let live = event(&mut owner).await;
    assert_eq!(live["seq"], 4);
    assert_eq!(live["kind"], "delete");
    f.state.message_delivery.flush().await;
    assert!(
        super::activity::collect(activity, &mut unwatched)
            .await
            .is_empty()
    );
    subscribe(&mut watched, private, 3).await;
    denied(&mut watched, private).await; // A leaked live frame would appear before denial.
    let mut replay = server.connect(&f.token).await;
    subscribe(&mut replay, private, 3).await;
    assert_eq!(event(&mut replay).await, live);
    ready(&mut replay, private, 4).await;
}
