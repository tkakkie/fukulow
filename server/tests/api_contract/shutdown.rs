use axum::{
    body::{Body, to_bytes},
    http::{Request, header},
};
use fukulow_server::app;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

use crate::app_state;

use super::document::{
    EXPECTED_API_OPERATIONS, HTTP_METHODS, assert_error_body_schema, assert_retry_after_schema,
    committed_openapi, generated_openapi,
};

#[test]
fn every_api_operation_documents_shutdown_retry_contract() {
    let committed = committed_openapi();
    let generated = generated_openapi();
    for document in [committed, generated] {
        let mut operations = 0;
        for (path, item) in document["paths"].as_object().unwrap() {
            assert!(
                path.starts_with("/api/v1/"),
                "static paths are outside OpenAPI"
            );
            for method in HTTP_METHODS {
                let Some(operation) = item.get(method) else {
                    continue;
                };
                operations += 1;
                let response = &operation["responses"]["503"];
                assert_error_body_schema(response, format_args!("{method} {path}"));
                let description = response["description"].as_str().unwrap();
                assert!(description.contains("shutting_down"), "{method} {path}");
                assert!(
                    description.contains("instance is stopping"),
                    "{method} {path}"
                );
                assert!(
                    description.contains("same client_message_id"),
                    "{method} {path}"
                );
                let headers = &response["headers"];
                assert_retry_after_schema(
                    &headers["Retry-After"]["schema"],
                    format_args!("{method} {path}"),
                );
                assert_eq!(
                    headers["Retry-After"]["description"],
                    "Jittered retry delay in seconds (1 through 5)",
                    "{method} {path}"
                );
                assert_eq!(
                    headers["Cache-Control"]["description"], "no-store",
                    "{method} {path}"
                );
                if method == "post" && path.ends_with("/messages") {
                    assert!(description.contains("send admission unavailable before the charge"));
                    assert!(description.contains("full send admission queue"));
                    assert!(description.contains("Persistence has not started"));
                    assert!(
                        operation["responses"]["500"]["description"]
                            .as_str()
                            .unwrap()
                            .contains("retry with the same client_message_id")
                    );
                } else if method == "get" && path == "/api/v1/orgs/{org}/channels" {
                    assert!(description.contains("channel list admission unavailable"));
                } else if (path.contains("/timeline")
                    || path.contains("/topics")
                    || path.ends_with("/chain")
                    || path.ends_with("/reply-counts"))
                    && !path.ends_with("/read")
                {
                    assert!(description.contains("Projection watermark admission unavailable"));
                }
            }
        }
        assert_eq!(operations, EXPECTED_API_OPERATIONS);
    }
}

#[tokio::test]
async fn shutdown_rejects_every_api_operation_and_static_requests_with_retry_contract() {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .unwrap();
    let state = app_state(pool);
    let shutdown = state.shutdown.clone();
    let router = app(state, Default::default());
    shutdown.begin();
    let document = generated_openapi();
    let mut requests = Vec::new();
    for (path, item) in document["paths"].as_object().unwrap() {
        let path = path
            .replace("{org}", &Uuid::nil().to_string())
            .replace("{id}", &Uuid::nil().to_string())
            .replace("{topic_id}", &Uuid::nil().to_string())
            .replace("{message_id}", &Uuid::nil().to_string())
            .replace("{channel_id}", &Uuid::nil().to_string())
            .replace("{member_id}", &Uuid::nil().to_string());
        for method in HTTP_METHODS {
            if item.get(method).is_some() {
                requests.push((method.to_uppercase(), path.clone()));
            }
        }
    }
    assert_eq!(requests.len(), EXPECTED_API_OPERATIONS);
    requests.extend(
        [
            "/",
            "/assets/missing.js",
            "/channels/general",
            "/api/v1/nope",
        ]
        .map(|path| ("GET".into(), path.into())),
    );
    for (method, path) in requests {
        // Malformed bodies and absent credentials/Origin must not bypass the outer rejection.
        let response = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(method.as_str())
                    .uri(&path)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from("{"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), 503, "{method} {path}");
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(
            response.headers()[header::X_CONTENT_TYPE_OPTIONS],
            "nosniff"
        );
        assert_eq!(
            response.headers()[header::REFERRER_POLICY],
            "strict-origin-when-cross-origin"
        );
        assert!(
            response.headers()[header::CONTENT_SECURITY_POLICY]
                .to_str()
                .unwrap()
                .contains("default-src 'none'; script-src 'self'")
        );
        let retry: u64 = response.headers()[header::RETRY_AFTER]
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        assert!((1..=5).contains(&retry), "{method} {path}: {retry}");
        let body = to_bytes(response.into_body(), 1024).await.unwrap();
        if method == "HEAD" {
            assert!(body.is_empty(), "{method} {path}");
        } else {
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({"error": "shutting_down"})
            );
        }
    }
}
