use crate::{support, test_support};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::Response,
};
use fukulow_server::{AppState, app};
use serde_json::{Value, json};
use sqlx::PgPool;
use tower::ServiceExt;
use uuid::Uuid;

pub(super) const PASSWORD: &str = "correct horse battery staple";

pub(super) fn app_state(pool: PgPool) -> AppState {
    support::app_state(test_support::app_pools(pool))
}

pub(super) fn router(app_pool: &PgPool) -> Router {
    app(app_state(app_pool.clone()), Default::default())
}

pub(super) fn router_with_cookie_security(app_pool: &PgPool, cookie_secure: bool) -> Router {
    let mut state = app_state(app_pool.clone());
    state.cookie_secure = cookie_secure;
    app(state, Default::default())
}

pub(super) async fn request(
    app: &Router,
    method: &str,
    path: &str,
    body: Value,
    headers: &[(&str, &str)],
) -> Response {
    request_from(app, method, path, body, headers, "192.0.2.1:1234").await
}

async fn request_from(
    app: &Router,
    method: &str,
    path: &str,
    body: Value,
    headers: &[(&str, &str)],
    peer: &str,
) -> Response {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json")
        .extension(axum::extract::ConnectInfo(
            peer.parse::<std::net::SocketAddr>().unwrap(),
        ));
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    app.clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap()
}

pub(super) async fn body(response: Response) -> Value {
    serde_json::from_slice(&to_bytes(response.into_body(), 32 * 1024).await.unwrap()).unwrap()
}

pub(super) fn setup_input() -> Value {
    json!({"setup_token": "setup-token-test-only", "organization_name": "Organization A", "name": "Owner A", "email": "Owner@Example.com", "password": PASSWORD})
}

pub(super) async fn setup(app: &Router) -> Value {
    let response = request(app, "POST", "/api/v1/setup", setup_input(), &[]).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    body(response).await
}

pub(super) async fn sign_in(app: &Router, password: &str) -> Response {
    request(
        app,
        "POST",
        "/api/v1/native/session",
        json!({"email": "owner@example.com", "password": password}),
        &[],
    )
    .await
}

// Reusable fixture for later tenant denial tests. The production setup API is
// deliberately single-use; insert the second organization only through test SQL.
pub(super) async fn two_organizations(admin: &PgPool, app: &Router) -> (Value, Uuid) {
    let first = setup(app).await;
    let first_id: Uuid = first["organization"]["organization_id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let second_id = Uuid::new_v4();
    sqlx::query("INSERT INTO organizations (organization_id, name) VALUES ($1, 'Organization B')")
        .bind(second_id)
        .execute(admin)
        .await
        .unwrap();
    // Use the same member id and email in both organizations to catch joins
    // which accidentally omit the organization_id part of a composite key.
    sqlx::query("INSERT INTO users (organization_id, id, account_id, name, role) SELECT $1, id, account_id, 'Owner B', 'guest' FROM users WHERE organization_id = $2")
        .bind(second_id).bind(first_id).execute(admin).await.unwrap();
    (first, second_id)
}

pub(super) async fn sign_in_from(
    app: &Router,
    peer: &str,
    email: &str,
    password: &str,
    forwarded: Option<&str>,
) -> Response {
    let forwarded = forwarded.map(|value| ("x-forwarded-for", value));
    request_from(
        app,
        "POST",
        "/api/v1/session",
        json!({"email": email, "password": password}),
        forwarded.as_slice(),
        peer,
    )
    .await
}
