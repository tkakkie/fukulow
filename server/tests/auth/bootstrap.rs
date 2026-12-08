use super::support::{PASSWORD, app_state, body, request, router, setup, setup_input};
use crate::test_support::TestPools;
use axum::{
    body::Body,
    http::{Request, StatusCode, header},
};
use fukulow_server::app;
use serde_json::{Value, json};
use sqlx::PgPool;
use tower::ServiceExt;
use uuid::Uuid;

async fn assert_setup_status(app_pool: &PgPool, setup_required: bool) {
    for setup_token in [
        "setup-status-test-only".into(),
        "another-status-test-only".into(),
    ] {
        let mut state = app_state(app_pool.clone());
        state.setup_token = setup_token;
        let app = app(state, Default::default());
        let response = app
            .oneshot(Request::get("/api/v1/setup").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        assert!(!response.headers().contains_key(header::SET_COOKIE));
        // Exact equality denies any disclosure of organization, member or token data.
        assert_eq!(
            body(response).await,
            json!({"setup_required": setup_required})
        );
    }
}

#[fukulow_test::test]
async fn setup_status_empty_database_is_public_and_reveals_only_boolean(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    assert_setup_status(&pools.app, true).await;
    let counts: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM organizations), (SELECT count(*) FROM users), (SELECT count(*) FROM account_sessions)",
    )
    .fetch_one(&pools.admin)
    .await
    .unwrap();
    assert_eq!(counts, (0, 0, 0));
}

#[fukulow_test::test]
async fn setup_status_after_setup_is_public_and_reveals_only_boolean(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    setup(&router(&pools.app)).await;
    assert_setup_status(&pools.app, false).await;
    let counts: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM organizations), (SELECT count(*) FROM users), (SELECT count(*) FROM account_sessions)",
    )
    .fetch_one(&pools.admin)
    .await
    .unwrap();
    assert_eq!(counts, (1, 1, 0));
}

#[fukulow_test::test]
async fn setup_works_once_and_is_atomic(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let app = router(&pools.app);
    let (a, b) = tokio::join!(
        request(&app, "POST", "/api/v1/setup", setup_input(), &[]),
        request(&app, "POST", "/api/v1/setup", setup_input(), &[])
    );
    let mut statuses = [a.status().as_u16(), b.status().as_u16()];
    statuses.sort();
    assert_eq!(statuses, [201, 409]);
    assert_eq!(
        request(&app, "POST", "/api/v1/setup", setup_input(), &[])
            .await
            .status(),
        StatusCode::CONFLICT
    );
    let organization_id = body(if a.status() == StatusCode::CREATED {
        a
    } else {
        b
    })
    .await["organization"]["organization_id"]
        .as_str()
        .unwrap()
        .parse::<Uuid>()
        .unwrap();
    let (count, hash, role): (i64, String, String) = sqlx::query_as(
        "SELECT count(*) OVER (), a.password_hash, u.role FROM users u JOIN accounts a ON a.id = u.account_id WHERE u.organization_id = $1",
    )
    .bind(organization_id)
    .fetch_one(&pools.admin)
    .await
    .unwrap();
    assert_eq!(count, 1);
    assert!(hash.starts_with("$argon2id$"));
    assert!(!hash.contains(PASSWORD));
    assert_eq!(role, "owner");
}

#[tokio::test]
async fn json_rejections_use_error_body_on_setup_and_sign_in() {
    // Rejections must happen without accessing a database or password workers.
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .unwrap();
    for (path, setup_token) in [
        ("/api/v1/setup", None),
        ("/api/v1/setup", Some("setup-token-test-only")),
        ("/api/v1/session", None),
        ("/api/v1/native/session", None),
    ] {
        let mut state = app_state(pool.clone());
        if let Some(setup_token) = setup_token {
            state.setup_token = setup_token.to_owned();
        }
        let app = app(state, Default::default());
        let valid_input = if path == "/api/v1/setup" {
            setup_input()
        } else {
            json!({"email": "owner@example.com", "password": PASSWORD})
        };
        let mut wrong_type = valid_input.clone();
        wrong_type["password"] = json!(123);
        let mut unknown_field = valid_input.clone();
        unknown_field["unexpected"] = json!(true);
        let mut oversized = valid_input.clone();
        oversized["password"] = json!("x".repeat(16 * 1024));
        for (content_type, input, status, error) in [
            (
                Some("application/json"),
                "{".into(),
                StatusCode::BAD_REQUEST,
                "invalid input",
            ),
            (
                Some("application/json"),
                String::new(),
                StatusCode::BAD_REQUEST,
                "invalid input",
            ),
            (
                Some("application/json"),
                "{}".into(),
                StatusCode::BAD_REQUEST,
                "invalid input",
            ),
            (
                Some("application/json"),
                wrong_type.to_string(),
                StatusCode::BAD_REQUEST,
                "invalid input",
            ),
            (
                Some("application/json"),
                unknown_field.to_string(),
                StatusCode::BAD_REQUEST,
                "invalid input",
            ),
            (
                None,
                valid_input.to_string(),
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "expected application/json",
            ),
            (
                Some("text/plain"),
                valid_input.to_string(),
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "expected application/json",
            ),
            (
                Some("application/json"),
                oversized.to_string(),
                StatusCode::PAYLOAD_TOO_LARGE,
                "request body too large",
            ),
        ] {
            let mut request = Request::post(path).extension(axum::extract::ConnectInfo(
                "192.0.2.1:1234".parse::<std::net::SocketAddr>().unwrap(),
            ));
            if let Some(content_type) = content_type {
                request = request.header(header::CONTENT_TYPE, content_type);
            }
            let response = app
                .clone()
                .oneshot(request.body(Body::from(input)).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), status, "{path}: {error}");
            assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            assert!(!response.headers().contains_key(header::SET_COOKIE));
            assert_eq!(body(response).await, json!({"error": error}));
        }
    }
}

#[fukulow_test::test]
async fn setup_token_is_required_and_does_not_reveal_bootstrap_state(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let setup_token = "setup-token-test-only";
    let mut state = app_state(pools.app.clone());
    state.setup_token = setup_token.into();
    let app = app(state, Default::default());
    let expected = json!({"error": "invalid credentials"});
    for completed in [false, true] {
        for token in [
            None,
            Some(Value::Null),
            Some(json!("")),
            Some(json!("wrong-token-test-only")),
            Some(json!("setup-token-test-onlY")),
            Some(json!("setup-token-test-only-longer")),
            Some(json!("setup-token-test-only\u{200b}")),
        ] {
            let mut input = setup_input();
            input.as_object_mut().unwrap().remove("setup_token");
            if let Some(token) = token {
                input["setup_token"] = token;
            }
            let response = request(&app, "POST", "/api/v1/setup", input, &[]).await;
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            assert_eq!(body(response).await, expected);
        }
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM organizations")
            .fetch_one(&pools.admin)
            .await
            .unwrap();
        assert_eq!(count, i64::from(completed));
        let mut input = setup_input();
        input["setup_token"] = json!(setup_token);
        let response = request(&app, "POST", "/api/v1/setup", input, &[]).await;
        assert_eq!(
            response.status(),
            if completed {
                StatusCode::CONFLICT
            } else {
                StatusCode::CREATED
            }
        );
    }
}

#[fukulow_test::test]
async fn setup_rejects_wrong_token_with_default_test_configuration(admin: PgPool) {
    let app_pool = TestPools::new(admin).await.app;
    let app = router(&app_pool);
    let mut input = setup_input();
    input["setup_token"] = json!("client-supplied-test-only");
    assert_eq!(
        request(&app, "POST", "/api/v1/setup", input, &[])
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn setup_token_precedes_semantic_validation_and_database_access() {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .unwrap();
    let app = app(app_state(pool), Default::default());
    for token in [None, Some(""), Some("wrong-token-test-only")] {
        let mut input = setup_input();
        input.as_object_mut().unwrap().remove("setup_token");
        input["email"] = json!("invalid");
        input["password"] = json!("short");
        if let Some(token) = token {
            input["setup_token"] = json!(token);
        }
        let response = request(&app, "POST", "/api/v1/setup", input, &[]).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(
            body(response).await,
            json!({"error": "invalid credentials"})
        );
    }
}

#[fukulow_test::test]
async fn invalid_setup_does_not_consume_bootstrap(admin: PgPool) {
    let app_pool = TestPools::new(admin).await.app;
    let app = router(&app_pool);
    for (field, value) in [
        ("password", "short"),
        ("email", "invalid"),
        ("organization_name", "  "),
        ("name", ""),
    ] {
        let mut input = setup_input();
        input[field] = json!(value);
        assert_eq!(
            request(&app, "POST", "/api/v1/setup", input, &[])
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
    }
    setup(&app).await;
}
