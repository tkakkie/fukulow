#![cfg(test)]

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use fukulow_server::app;
use serde_json::{Value, json};
use sqlx::PgPool;
use tower::ServiceExt;
use uuid::Uuid;

mod support;
#[path = "support/pools.rs"]
mod test_support;

async fn post(app: &Router, path: &str, token: &str, data: Value) -> axum::response::Response {
    app.clone()
        .oneshot(
            Request::post(path)
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header(header::CONTENT_TYPE, "application/json")
                .extension(axum::extract::ConnectInfo(
                    "192.0.2.1:1234".parse::<std::net::SocketAddr>().unwrap(),
                ))
                .body(Body::from(data.to_string()))
                .unwrap(),
        )
        .await
        .unwrap()
}

async fn json_response(response: axum::response::Response, status: StatusCode) -> Value {
    let actual = response.status();
    let bytes = to_bytes(response.into_body(), 32 * 1024).await.unwrap();
    assert_eq!(actual, status, "{}", String::from_utf8_lossy(&bytes));
    serde_json::from_slice(&bytes).unwrap()
}

#[fukulow_test::test]
async fn production_edit_is_disabled(pool: PgPool) {
    let test_support::TestPools {
        admin,
        app: restricted,
    } = test_support::TestPools::new(pool).await;
    let app = app(
        support::app_state(test_support::app_pools(restricted)),
        Default::default(),
    );
    let password = "correct horse battery staple";
    let identity = json_response(
        post(
            &app,
            "/api/v1/setup",
            "",
            json!({
                "setup_token":"setup-token-test-only","organization_name":"Edit test",
                "name":"Owner","email":"owner@example.com","password":password
            }),
        )
        .await,
        StatusCode::CREATED,
    )
    .await;
    let org = identity["organization"]["organization_id"]
        .as_str()
        .unwrap();
    let session = json_response(
        post(
            &app,
            "/api/v1/native/session",
            "",
            json!({
                "email":"owner@example.com","password":password
            }),
        )
        .await,
        StatusCode::OK,
    )
    .await;
    let token = session["token"].as_str().unwrap();
    let scope = format!("/api/v1/orgs/{org}/channels");
    let channel = json_response(
        post(
            &app,
            &scope,
            token,
            json!({
                "name":"Edit test", "visibility":"public"
            }),
        )
        .await,
        StatusCode::CREATED,
    )
    .await;
    let channel_id = channel["id"].as_str().unwrap();
    let base = format!("{scope}/{channel_id}/messages");
    let original = json_response(
        post(
            &app,
            &base,
            token,
            json!({
                "client_message_id":Uuid::new_v4(),"body":"original needle"
            }),
        )
        .await,
        StatusCode::CREATED,
    )
    .await;
    let id = original["id"].as_str().unwrap();
    let snapshot = || async {
        sqlx::query_scalar::<_, Value>(
            "SELECT jsonb_build_array(
                (SELECT jsonb_agg(m) FROM messages m WHERE organization_id=$1),
                (SELECT jsonb_agg(s) FROM channel_message_sequences s WHERE organization_id=$1),
                (SELECT jsonb_agg(l) FROM channel_log l WHERE organization_id=$1),
                (SELECT jsonb_agg(r) FROM operation_receipts r WHERE organization_id=$1),
                (SELECT jsonb_agg(t ORDER BY term) FROM message_search_terms t WHERE organization_id=$1))",
        ).bind(org.parse::<Uuid>().unwrap()).fetch_one(&admin).await.unwrap()
    };
    let before = snapshot().await;
    let valid = post(
        &app,
        &format!("{base}/{id}/edit"),
        token,
        json!({
            "operation_id":Uuid::new_v4(),"expected_version":original["version"],"body":"changed"
        }),
    )
    .await;
    let invalid = post(
        &app,
        "/api/v1/orgs/invalid/channels/invalid/messages/invalid/edit",
        "",
        json!({"invalid": "x".repeat(40 * 1024)}),
    )
    .await;
    for response in [valid, invalid] {
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert!(!response.headers().contains_key(header::RETRY_AFTER));
        assert_eq!(
            json_response(response, StatusCode::SERVICE_UNAVAILABLE).await,
            json!({"error":"message_writes_disabled"})
        );
    }
    assert_eq!(snapshot().await, before);
}
