use super::support::{PASSWORD, body, request, router, setup, setup_input, sign_in};
use crate::test_support::TestPools;
use axum::{
    http::{StatusCode, header},
    response::Response,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

async fn assert_internal_error(response: Response) {
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert!(!response.headers().contains_key(header::SET_COOKIE));
    // Exact equality excludes SQL, table/column names, credentials and worker details.
    assert_eq!(body(response).await, json!({"error": "internal error"}));
}

#[fukulow_test::test]
async fn auth_extractor_database_failures_return_generic_500_on_all_protected_endpoints(
    admin: PgPool,
) {
    let pools = TestPools::new(admin).await;
    let app = router(&pools.app);
    let identity = setup(&app).await;
    let session = body(
        sign_in(
            &app,
            identity["organization"]["organization_id"]
                .as_str()
                .unwrap(),
            PASSWORD,
        )
        .await,
    )
    .await;
    let authorization = format!("Bearer {}", session["token"].as_str().unwrap());
    let headers = [
        ("authorization", authorization.as_str()),
        ("host", "chat.example"),
        ("origin", "https://chat.example"),
    ];
    assert_eq!(
        request(&app, "GET", "/api/v1/me", Value::Null, &headers)
            .await
            .status(),
        StatusCode::OK
    );
    // Break identity resolution after establishing a valid session, without changing handlers.
    sqlx::query(
        "ALTER TABLE account_sessions RENAME COLUMN account_id TO injected_unavailable_account",
    )
    .execute(&pools.admin)
    .await
    .unwrap();
    let org = identity["organization"]["organization_id"]
        .as_str()
        .unwrap();
    let channels = format!("/api/v1/orgs/{org}/channels");
    let ws = format!("/api/v1/orgs/{org}/ws");
    let messages = format!("/api/v1/orgs/{org}/channels/{}/messages", Uuid::new_v4());
    for (method, path, input) in [
        ("GET", "/api/v1/me", Value::Null),
        ("DELETE", "/api/v1/session", Value::Null),
        ("GET", channels.as_str(), Value::Null),
        (
            "POST",
            channels.as_str(),
            json!({"name": "Channel", "visibility": "public"}),
        ),
        ("GET", messages.as_str(), Value::Null),
        (
            "POST",
            messages.as_str(),
            json!({"client_message_id": Uuid::new_v4(), "body": "Message"}),
        ),
        ("GET", ws.as_str(), Value::Null),
    ] {
        assert_internal_error(request(&app, method, path, input, &headers).await).await;
    }
    assert_eq!(
        request(&app, "GET", "/api/v1/me", Value::Null, &[])
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
}

#[fukulow_test::test]
async fn public_endpoint_database_failures_return_generic_500(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let app = router(&pools.app);
    sqlx::raw_sql("ALTER TABLE accounts RENAME TO injected_unavailable_accounts; ALTER TABLE organizations RENAME TO injected_unavailable_organizations;")
        .execute(&pools.admin)
        .await
        .unwrap();
    for (method, path, input) in [
        ("GET", "/api/v1/setup", Value::Null),
        ("POST", "/api/v1/setup", setup_input()),
        (
            "POST",
            "/api/v1/session",
            json!({"email": "owner@example.com", "password": PASSWORD}),
        ),
        (
            "POST",
            "/api/v1/native/session",
            json!({"email": "owner@example.com", "password": PASSWORD}),
        ),
    ] {
        assert_internal_error(request(&app, method, path, input, &[]).await).await;
    }
}

#[fukulow_test::test]
async fn sign_out_database_failure_returns_generic_500_and_preserves_session(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let app = router(&pools.app);
    let identity = setup(&app).await;
    let session = body(
        sign_in(
            &app,
            identity["organization"]["organization_id"]
                .as_str()
                .unwrap(),
            PASSWORD,
        )
        .await,
    )
    .await;
    let authorization = format!("Bearer {}", session["token"].as_str().unwrap());
    let headers = [("authorization", authorization.as_str())];
    sqlx::raw_sql("CREATE FUNCTION fail_session_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected session deletion failure'; END $$; CREATE TRIGGER fail_session_delete BEFORE DELETE ON account_sessions FOR EACH ROW EXECUTE FUNCTION fail_session_delete();")
        .execute(&pools.admin).await.unwrap();
    assert_internal_error(request(&app, "DELETE", "/api/v1/session", Value::Null, &headers).await)
        .await;
    assert_eq!(
        request(&app, "GET", "/api/v1/me", Value::Null, &headers)
            .await
            .status(),
        StatusCode::OK
    );
}
