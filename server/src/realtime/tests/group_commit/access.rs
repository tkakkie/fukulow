use super::*;

#[fukulow_test::test]
async fn send_group_live_and_replay_keep_foreign_private_and_session_fences(pool: PgPool) {
    let f = grouped_fixture(&pool).await;
    sqlx::query("UPDATE channels SET visibility='private' WHERE organization_id=$1 AND id=$2")
        .bind(f.organization)
        .bind(f.channel)
        .execute(&pool)
        .await
        .unwrap();
    let (reader, private_token) = member(&pool, f.organization).await;
    for id in [f.member, reader] {
        sqlx::query(
            "INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)",
        )
        .bind(f.organization)
        .bind(f.channel)
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    }
    let (_, nonmember) = member(&pool, f.organization).await;
    let foreign_org = organization(&pool).await;
    let (_, foreign_token) = member(&pool, foreign_org).await;
    sqlx::query("INSERT INTO channels (organization_id,id,name,visibility) VALUES ($1,$2,'Foreign','public')")
        .bind(foreign_org).bind(f.channel).execute(&pool).await.unwrap();
    let expired = super::super::session::another_session(&pool, f.organization, f.member).await;
    let seed = post(&f, f.channel).await;
    f.state.message_delivery.flush().await;
    let mut allowed = watch(&f, 1).await;
    let mut private = f.server.connect(&private_token).await;
    let mut ended_live = f.server.connect(&expired).await;
    let mut foreign = f.server.connect(&foreign_token).await;
    for (socket, after) in [(&mut private, 1), (&mut ended_live, 1), (&mut foreign, 0)] {
        subscribe(socket, f.channel, after).await;
        ready(socket, f.channel, after).await;
    }
    let mut refused = f.server.connect(&nonmember).await;
    subscribe(&mut refused, f.channel, 0).await;
    denied(&mut refused, f.channel).await;

    let seed_key = Uuid::new_v4();
    let blocked = messages::pause_commit(seed_key);
    let head = start(&f, "POST", "messages", payload(seed_key, "head"));
    blocked.entered().await;
    let key = Uuid::new_v4();
    let publication = messages::pause_publication(key);
    let a = queue(&f, "messages", payload(key, "a")).await;
    let b = queue(
        &f,
        "messages",
        payload(Uuid::new_v4(), &format!("b @{{member:{}}}", f.member)),
    )
    .await;
    blocked.release();
    json_response(head.await.unwrap(), StatusCode::CREATED).await;
    for socket in [&mut allowed, &mut private, &mut ended_live] {
        assert_eq!(event(socket).await["seq"], 2);
    }
    let a = json_response(a.await.unwrap(), StatusCode::CREATED).await;
    let b = json_response(b.await.unwrap(), StatusCode::CREATED).await;
    publication.entered().await;

    let mut ended_replay = f.server.connect(&expired).await;
    let replay = hooks::register(f.channel, hooks::Phase::Frame, 3);
    subscribe(&mut ended_replay, f.channel, 2).await;
    replay.entered().await;
    assert_eq!(
        request(&f.app, "DELETE", "/api/v1/session", &expired, Value::Null)
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    sqlx::query(
        "DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3",
    )
    .bind(f.organization)
    .bind(f.channel)
    .bind(reader)
    .execute(&pool)
    .await
    .unwrap();
    replay.release();
    publication.release();
    closed(&mut ended_live, 4001).await;
    closed(&mut ended_replay, 4001).await;
    assert_eq!(
        event(&mut private).await,
        json!({"type":"channel_access_lost","channel_id":f.channel})
    );
    for ack in [a, b] {
        assert_eq!(event(&mut allowed).await["message"], ack);
    }
    silent(&mut foreign).await;
    subscribe(&mut private, f.channel, 0).await;
    denied(&mut private, f.channel).await;
    subscribe(&mut refused, f.channel, 0).await;
    denied(&mut refused, f.channel).await;

    let path = format!("/api/v1/channels/{}/events?after_seq=0", f.channel);
    for token in [&private_token, &nonmember] {
        assert_eq!(
            request(&f.app, "GET", &path, token, Value::Null)
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
    }
    let page = json_response(
        request(&f.app, "GET", &path, &foreign_token, Value::Null).await,
        StatusCode::OK,
    )
    .await;
    assert_eq!(page["events"], json!([]));
    assert_eq!(
        request(&f.app, "GET", &path, &expired, Value::Null)
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let page = json_response(
        request(&f.app, "GET", &path, &f.token, Value::Null).await,
        StatusCode::OK,
    )
    .await;
    assert_eq!(page["events"][0]["message"], seed);
    assert_eq!(page["events"].as_array().unwrap().len(), 4);
}
