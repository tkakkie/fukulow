use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use fukulow_server::{AppState, ServeOptions, app, database::PoolConfig};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn production_reaction_writes_are_disabled_before_database_access() {
    let options = "postgres://unused:unused@127.0.0.1:1/unused"
        .parse()
        .unwrap();
    let pools = PoolConfig::configured(None, None)
        .unwrap()
        .connect_lazy_split(options, None);
    let app = app(
        AppState::new(pools, "setup-token-test-only".into(), Default::default()),
        ServeOptions::default(),
    );
    for (org, body) in [(Uuid::nil().to_string(), "{}"), ("invalid".into(), "{")] {
        let response = app
            .clone()
            .oneshot(
                Request::post(format!(
                    "/api/v1/orgs/{org}/channels/{}/messages/{}/reactions",
                    Uuid::nil(),
                    Uuid::nil()
                ))
                .header(header::AUTHORIZATION, format!("Bearer {}", "d".repeat(64)))
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body))
                .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert!(response.headers().get(header::RETRY_AFTER).is_none());
        let payload = to_bytes(response.into_body(), 1024).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&payload).unwrap(),
            json!({"error":"reaction_writes_disabled"})
        );
    }
}
