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
async fn denied_channel_and_topic_marks_stay_silent(pool: PgPool) {
    for case in [
        "ungranted_guest",
        "revoked_guest",
        "demoted",
        "revoked_private",
        "private_owner",
        "private_admin",
    ] {
        let f = fixture(&pool).await;
        owner(&pool, &f).await;
        let (target, token) = member(&pool, f.organization).await;
        let channel = if case.contains("private") {
            channel(&pool, f.organization, f.member, true).await
        } else {
            f.channel
        };
        match case {
            "ungranted_guest" | "revoked_guest" => role(&pool, &f, target, "guest").await,
            "private_owner" => role(&pool, &f, target, "owner").await,
            "private_admin" => role(&pool, &f, target, "admin").await,
            _ => {}
        }
        send(&f, &f.token, channel, Uuid::new_v4(), "Main").await;
        let topic_message = send_to_read_notice_topic(&f, channel).await;
        let foreign_channel = super::channel(&pool, f.organization, f.member, true).await;
        let foreign_topic = send_to_read_notice_topic(&f, foreign_channel).await;
        if case.starts_with("revoked") {
            grant(&pool, &f, channel, target).await;
            assert_eq!(
                request(
                    &f.app,
                    "DELETE",
                    &format!("/api/v1/channels/{channel}/members/{target}"),
                    &f.token,
                    Value::Null
                )
                .await
                .status(),
                StatusCode::NO_CONTENT
            );
        }
        if case == "demoted" {
            role(&pool, &f, target, "guest").await;
        }

        f.state.message_delivery.flush().await;
        f.state
            .message_delivery
            .channel_access
            .activity
            .drained()
            .await;
        let second = session::another_session(&pool, f.organization, target).await;
        let mut own = connect(&f, &second).await;
        let mut other = connect(&f, &f.token).await;
        let topic = topic_message["topic_id"].as_str().unwrap();
        let scopes = [
            (format!("topics/{topic}/read"), json!(topic)),
            ("read".into(), Value::Null),
        ];
        for (suffix, _) in &scopes {
            let response = request(
                &f.app,
                "PUT",
                &format!("/api/v1/channels/{channel}/{suffix}"),
                &token,
                json!({"read_seq":999}),
            )
            .await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{case}: {suffix}");
            let error: Value =
                serde_json::from_slice(&to_bytes(response.into_body(), 32768).await.unwrap())
                    .unwrap();
            assert_eq!(error, json!({"error":"channel not found"}));
            assert_eq!(
                notices(&f, &mut own).await,
                Vec::<Value>::new(),
                "{case}: {suffix}"
            );
            assert_eq!(
                notices(&f, &mut other).await,
                Vec::<Value>::new(),
                "{case}: {suffix}"
            );
        }

        grant(&pool, &f, channel, target).await;
        send(&f, &f.token, channel, Uuid::new_v4(), "New main").await;
        let next = send_to_read_notice_topic(&f, channel).await;
        assert_eq!(next["created_seq"], 4);
        assert_eq!(next["topic_id"], topic);
        f.state.message_delivery.flush().await;
        assert!(!notices(&f, &mut own).await.is_empty());
        let foreign = foreign_topic["topic_id"].as_str().unwrap();
        let response = request(
            &f.app,
            "PUT",
            &format!("/api/v1/channels/{channel}/topics/{foreign}/read"),
            &token,
            json!({"read_seq":999}),
        )
        .await;
        assert_eq!(
            response.status(),
            StatusCode::NOT_FOUND,
            "{case}: foreign Topic"
        );
        let error: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 32768).await.unwrap()).unwrap();
        assert_eq!(error, json!({"error":"topic_not_found"}));
        assert!(notices(&f, &mut own).await.is_empty());
        assert!(notices(&f, &mut other).await.is_empty());
        for ((suffix, topic_id), read_seq) in scopes.into_iter().zip([4, 3]) {
            let response = request(
                &f.app,
                "PUT",
                &format!("/api/v1/channels/{channel}/{suffix}"),
                &token,
                json!({"read_seq":read_seq}),
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK, "{case}: {suffix}");
            assert_eq!(
                notices(&f, &mut own).await,
                vec![
                    json!({"type":"read_position_changed","channel_id":channel,"topic_id":topic_id,"read_seq":read_seq})
                ],
                "{case}: {suffix}"
            );
            assert!(notices(&f, &mut other).await.is_empty());
        }
    }
}

async fn send_to_read_notice_topic(f: &Fixture, channel: Uuid) -> Value {
    let response = request(
        &f.app,
        "POST",
        &format!("/api/v1/channels/{channel}/messages"),
        &f.token,
        json!({"client_message_id":Uuid::new_v4(),"body":"Topic unread","topic_name":"Activity topic"}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    serde_json::from_slice(&to_bytes(response.into_body(), 32768).await.unwrap()).unwrap()
}
