use super::*;

#[fukulow_test::test]
async fn message_reads_include_edited_at_and_redact_every_returned_tombstone(pool: PgPool) {
    let (_, org, _, channel, token) = fixture(&pool).await;
    let mentioned = Uuid::new_v4();
    member(&pool, org, mentioned).await;
    let app = crate::app(
        AppState::for_test(pool.clone()).await,
        crate::ServeOptions {
            delete_writes: true,
            search_engine: super::super::search::SearchEngine::with_test_burst(100).unwrap(),
            ..Default::default()
        },
    );
    let send_input = json!({
        "client_message_id":Uuid::new_v4(), "body":format!("needle @{{member:{mentioned}}}"), "topic_name":"Topic",
    });
    let ack = sent(&app, &token, channel, send_input.clone()).await;
    assert!(ack.get("edited_at").is_none());
    assert_eq!(ack["mentions"][0]["member_id"], json!(mentioned));
    let id: Uuid = serde_json::from_value(ack["id"].clone()).unwrap();
    let topic = ack["topic_id"].as_str().unwrap();
    sqlx::query("UPDATE messages SET edited_at='2026-12-08 12:04:05.123456+09' WHERE organization_id=$1 AND id=$2")
        .bind(org).bind(id).execute(&pool).await.unwrap();
    let base = format!("/api/v1/channels/{channel}");
    let search_path = format!("/api/v1/orgs/{org}/search?q=needle&channel_id={channel}");
    for deleted in [false, true] {
        if deleted {
            let response = request(
                &app,
                "POST",
                &format!("{base}/messages/{id}/delete"),
                &token,
                json!({"operation_id":Uuid::new_v4(),"expected_version":1}),
            )
            .await;
            assert_eq!(
                response.status(),
                StatusCode::OK,
                "{}",
                body(response).await
            );
        }
        let ack = sent(&app, &token, channel, send_input.clone()).await;
        assert_payload(&ack, id, deleted);
        for (path, pointer) in [
            (format!("{base}/messages"), "/messages/0"),
            (format!("{base}/topics/{topic}/messages"), "/messages/0"),
            (format!("{base}/messages/{id}/chain"), "/messages/0"),
            (format!("{base}/timeline"), "/items/0/topic/latest_message"),
            (format!("{base}/topics"), "/topics/0/latest_message"),
            (format!("{base}/topics/{topic}"), "/topic/latest_message"),
            (
                format!("/api/v1/orgs/{org}/initial-timeline?channel_id={channel}"),
                "/timeline/page/items/0/topic/latest_message",
            ),
        ] {
            let response = request(&app, "GET", &path, &token, Value::Null).await;
            if deleted && path == format!("{base}/topics/{topic}") {
                assert_eq!(response.status(), StatusCode::NOT_FOUND);
                assert_eq!(body(response).await, json!({"error":"topic_not_found"}));
                continue;
            }
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            let page = body(response).await;
            if deleted && path != format!("{base}/messages") && !path.ends_with("/chain") {
                assert!(page.pointer(pointer).is_none(), "{path}: {page}");
                continue;
            }
            assert_payload(
                page.pointer(pointer)
                    .unwrap_or_else(|| panic!("{path}: {page}")),
                id,
                deleted,
            );
        }
        let search = request(&app, "GET", &search_path, &token, Value::Null).await;
        assert_eq!(search.status(), StatusCode::OK);
        let page = body(search).await;
        if deleted {
            assert_eq!(page["hits"], json!([]));
        } else {
            assert_payload(&page["hits"][0]["message"], id, false);
        }
    }
}

fn assert_payload(message: &Value, id: Uuid, deleted: bool) {
    assert_eq!(message["id"], json!(id), "{message}");
    assert_eq!(message["deleted"], deleted, "{message}");
    if deleted {
        for field in ["body", "mentions", "edited_at"] {
            assert!(message.get(field).is_none(), "{field}: {message}");
        }
    } else {
        assert_eq!(message["edited_at"], "2026-12-08T03:04:05.123456Z");
        assert!(message["body"].as_str().unwrap().starts_with("needle"));
        assert_eq!(message["mentions"].as_array().unwrap().len(), 1);
    }
}
