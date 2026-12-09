use super::*;

#[fukulow_test::test]
async fn topic_mark_read_notifies_with_topic_id_and_channel_mark_read_with_null(pool: PgPool) {
    let f = fixture(&pool).await;
    let (_, sender) = member(&pool, f.organization).await;
    send(&f, &sender, f.channel, Uuid::new_v4(), "Unread").await;
    let response = request(&f.app, "POST", &format!("/api/v1/channels/{}/messages", f.channel), &sender,
        json!({"client_message_id":Uuid::new_v4(),"body":"Topic unread","topic_name":"Activity topic"})).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let message: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 32768).await.unwrap()).unwrap();
    let topic = message["topic_id"].as_str().unwrap();
    let second = session::another_session(&pool, f.organization, f.member).await;
    let mut same = connect(&f, &second).await;
    let mut other = connect(&f, &sender).await;
    let response = request(
        &f.app,
        "PUT",
        &format!("/api/v1/channels/{}/topics/{topic}/read", f.channel),
        &f.token,
        json!({"read_seq":2}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        notices(&f, &mut same).await,
        vec![
            json!({"type":"read_position_changed","channel_id":f.channel,"topic_id":topic,"read_seq":2})
        ]
    );
    assert!(notices(&f, &mut other).await.is_empty());
    let response = request(
        &f.app,
        "PUT",
        &format!("/api/v1/channels/{}/read", f.channel),
        &f.token,
        json!({"read_seq":1}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        notices(&f, &mut same).await,
        vec![
            json!({"type":"read_position_changed","channel_id":f.channel,"topic_id":null,"read_seq":1})
        ]
    );
    assert!(notices(&f, &mut other).await.is_empty());
    let response = request(
        &f.app,
        "PUT",
        &format!("/api/v1/channels/{}/read", f.channel),
        &f.token,
        json!({"read_seq":1}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(notices(&f, &mut same).await.is_empty());
}

#[fukulow_test::test]
async fn mark_read_on_one_session_notifies_every_session_of_that_member_only(pool: PgPool) {
    let f = fixture(&pool).await;
    let (_, sender) = member(&pool, f.organization).await;
    send(&f, &sender, f.channel, Uuid::new_v4(), "Unread").await;
    let second = session::another_session(&pool, f.organization, f.member).await;
    let mut sockets = vec![
        connect(&f, &f.token).await,
        connect(&f, &f.token).await,
        connect(&f, &second).await,
    ];
    let mut denied = connect(&f, &sender).await;
    let response = request(
        &f.app,
        "PUT",
        &format!("/api/v1/channels/{}/read", f.channel),
        &f.token,
        json!({"read_seq":1}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    for socket in &mut sockets {
        assert_eq!(
            notices(&f, socket).await,
            vec![
                json!({"type":"read_position_changed","channel_id":f.channel,"topic_id":null,"read_seq":1})
            ]
        );
    }
    assert!(notices(&f, &mut denied).await.is_empty());
}

#[fukulow_test::test]
async fn shared_mark_publication_commits_and_fences_replaced_access(pool: PgPool) {
    use crate::messages::{enable_snapshot_fixture, pause_snapshot_mark, set_snapshot_visibility};

    let f = fixture(&pool).await;
    owner(&pool, &f).await;
    let (target, reader) = member(&pool, f.organization).await;
    let channel = channel(&pool, f.organization, f.member, true).await;
    enable_snapshot_fixture(&pool, f.organization).await;
    let initial = send_shared_topic(&f, channel).await;
    set_snapshot_visibility(&f.state.pool, f.organization, channel, true).await;
    let new = send_shared_topic(&f, channel).await;
    let topic = initial["topic_id"].as_str().unwrap();
    assert_eq!(new["created_seq"], 2);

    let second = session::another_session(&pool, f.organization, target).await;
    let mut old_socket = connect(&f, &second).await;
    subscribe(&mut old_socket, channel, 2).await;
    ready(&mut old_socket, channel, 2).await;
    let commit = pause_snapshot_mark(target, "before_commit");
    let publish = pause_snapshot_mark(target, "before_publication");
    let mark_path = format!("/api/v1/channels/{channel}/topics/{topic}/read");
    let old_mark = tokio::spawn({
        let (app, reader, path) = (f.app.clone(), reader.clone(), mark_path.clone());
        async move { request(&app, "PUT", &path, &reader, json!({"read_seq":2})).await }
    });
    commit.entered().await;
    assert!(notices(&f, &mut old_socket).await.is_empty());
    assert_eq!(topic_read_position(&f, channel, topic, &reader).await, 1);
    commit.release();
    publish.entered().await;
    assert_eq!(topic_read_position(&f, channel, topic, &reader).await, 2);

    let role_path = format!("/api/v1/orgs/{}/members/{target}/role", f.organization);
    let role = |value| request(&f.app, "PATCH", &role_path, &f.token, json!({"role":value}));
    assert_eq!(role("guest").await.status(), StatusCode::OK);
    let mut lost = false;
    let mut revoked = false;
    while !(lost && revoked) {
        let event = raw_event(&mut old_socket).await;
        lost |= event == json!({"type":"channel_access_lost","channel_id":channel});
        revoked |= event == json!({"type":"channel_access_revoked","channel_id":channel});
        assert_ne!(event["type"], "read_position_changed");
    }

    set_snapshot_visibility(&f.state.pool, f.organization, channel, false).await;
    assert_eq!(role("member").await.status(), StatusCode::OK);
    set_snapshot_visibility(&f.state.pool, f.organization, channel, true).await;
    let mut replacement = connect(&f, &reader).await;
    publish.release();
    assert_eq!(old_mark.await.unwrap().status(), StatusCode::OK);
    for socket in [&mut old_socket, &mut replacement] {
        assert!(
            !notices(&f, socket)
                .await
                .iter()
                .any(|n| n["type"] == "read_position_changed")
        );
    }
    let next = send_shared_topic(&f, channel).await;
    assert_eq!(next["created_seq"], 3);
    for socket in [&mut old_socket, &mut replacement] {
        assert_eq!(notices(&f, socket).await, vec![activity(channel, 3)]);
    }
    assert_eq!(
        request(&f.app, "PUT", &mark_path, &reader, json!({"read_seq":3}))
            .await
            .status(),
        StatusCode::OK
    );
    for socket in [&mut old_socket, &mut replacement] {
        assert_eq!(
            notices(&f, socket).await,
            vec![
                json!({"type":"read_position_changed","channel_id":channel,"topic_id":topic,"read_seq":3})
            ]
        );
    }
}

pub(super) async fn send_shared_topic(f: &Fixture, channel: Uuid) -> Value {
    let response = request(
        &f.app, "POST", &format!("/api/v1/channels/{channel}/messages"), &f.token,
        json!({"client_message_id":Uuid::new_v4(),"body":"Topic message","topic_name":"Shared topic"})
    ).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    serde_json::from_slice(&to_bytes(response.into_body(), 32768).await.unwrap()).unwrap()
}

pub(super) async fn topic_read_position(
    f: &Fixture,
    channel: Uuid,
    topic: &str,
    reader: &str,
) -> i64 {
    let response = request(
        &f.app,
        "GET",
        &format!("/api/v1/channels/{channel}/topics/{topic}"),
        reader,
        Value::Null,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 32768).await.unwrap()).unwrap();
    body["topic"]["read_seq"].as_i64().unwrap()
}
