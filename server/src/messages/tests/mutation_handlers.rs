use super::*;

#[fukulow_test::test]
async fn edit_and_delete_stubs_refuse_before_authentication_or_input_and_write_nothing(
    pool: PgPool,
) {
    let (app, org, _, channel, token) = fixture(&pool).await;
    let ack = sent(&app, &token, channel, input(Uuid::new_v4(), "original")).await;
    let id = ack["id"].as_str().unwrap();
    let snapshot = || async {
        sqlx::query_scalar::<_, Value>(
            "SELECT jsonb_build_array(
                (SELECT jsonb_agg(m) FROM messages m WHERE organization_id=$1),
                (SELECT jsonb_agg(s) FROM channel_message_sequences s WHERE organization_id=$1),
                (SELECT jsonb_agg(l) FROM channel_log l WHERE organization_id=$1),
                (SELECT jsonb_agg(r) FROM operation_receipts r WHERE organization_id=$1))",
        )
        .bind(org)
        .fetch_one(&pool)
        .await
        .unwrap()
    };
    let before = snapshot().await;
    for (operation, input) in [
        (
            "edit",
            json!({"operation_id":Uuid::new_v4(), "expected_version":1, "body":"changed"}),
        ),
        (
            "delete",
            json!({"operation_id":Uuid::new_v4(), "expected_version":1}),
        ),
    ] {
        let valid = request(
            &app,
            "POST",
            &format!("/api/v1/channels/{channel}/messages/{id}/{operation}"),
            &token,
            input,
        )
        .await;
        assert_disabled(valid).await;
        let invalid = app
            .clone()
            .oneshot(
                Request::post(format!(
                    "/api/v1/orgs/invalid/channels/invalid/messages/invalid/{operation}"
                ))
                .header(header::CONTENT_TYPE, "text/plain")
                .body(Body::from("x".repeat(40 * 1024)))
                .unwrap(),
            )
            .await
            .unwrap();
        assert_disabled(invalid).await;
    }
    assert_eq!(snapshot().await, before);
}

async fn assert_disabled(response: axum::response::Response) {
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert!(!response.headers().contains_key(header::RETRY_AFTER));
    assert_eq!(
        body(response).await,
        json!({"error":"message_writes_disabled"})
    );
}
