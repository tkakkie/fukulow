use crate::AppState;
use crate::test_support::http::{bearer_json_request, body};
use axum::{
    Router,
    http::{StatusCode, header},
    response::Response,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

pub(in crate::messages) async fn router(pool: &PgPool) -> Router {
    crate::app(AppState::for_test(pool.clone()).await, Default::default())
}

pub(in crate::messages) async fn request(
    app: &Router,
    method: &str,
    path: &str,
    token: &str,
    input: Value,
) -> Response {
    let path = scoped_path(path, token);
    bearer_json_request(app, method, &path, token, input).await
}

// Fixture SQL deliberately allows the same ids in separate Organizations.
pub(in crate::messages) async fn organization(pool: &PgPool) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO organizations (organization_id, name) VALUES ($1, 'Organization')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

pub(in crate::messages) async fn member(pool: &PgPool, organization_id: Uuid, id: Uuid) -> String {
    let account_id = Uuid::new_v4();
    sqlx::query("INSERT INTO accounts (id, email, password_hash) VALUES ($1, $2, 'unused')")
        .bind(account_id)
        .bind(format!("{account_id}@example.com"))
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO users (organization_id, id, account_id, name, role) VALUES ($1, $2, $3, 'Member', $4)")
        .bind(organization_id).bind(id).bind(account_id).bind("member").execute(pool).await.unwrap();
    // The prefix is fixture metadata for explicit Organization route construction.
    let token = format!(
        "{organization_id}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    sqlx::query("INSERT INTO account_sessions (token_hash, account_id) VALUES ($1, $2)")
        .bind(Sha256::digest(token.as_bytes()).to_vec())
        .bind(account_id)
        .execute(pool)
        .await
        .unwrap();
    token
}

pub(in crate::messages) async fn channel(
    pool: &PgPool,
    organization_id: Uuid,
    id: Uuid,
    creator: Uuid,
    private: bool,
) {
    sqlx::query(
        "INSERT INTO channels (organization_id, id, name, visibility) VALUES ($1, $2, $3, $4)",
    )
    .bind(organization_id)
    .bind(id)
    .bind(format!("Channel {id}"))
    .bind(if private { "private" } else { "public" })
    .execute(pool)
    .await
    .unwrap();
    if private {
        sqlx::query("INSERT INTO channel_members (organization_id, channel_id, member_id) VALUES ($1, $2, $3)")
            .bind(organization_id).bind(id).bind(creator).execute(pool).await.unwrap();
    }
}

pub(in crate::messages) async fn fixture(pool: &PgPool) -> (Router, Uuid, Uuid, Uuid, String) {
    let organization_id = organization(pool).await;
    let sender = Uuid::new_v4();
    let token = member(pool, organization_id, sender).await;
    let channel_id = Uuid::new_v4();
    channel(pool, organization_id, channel_id, sender, false).await;
    (
        router(pool).await,
        organization_id,
        sender,
        channel_id,
        token,
    )
}

pub(in crate::messages) fn input(client_message_id: Uuid, text: &str) -> Value {
    json!({"client_message_id": client_message_id, "body": text})
}

// A fixture crossing #620 must first satisfy the schema it upgrades from.
pub(in crate::messages) async fn seed_legacy_creates(pool: &PgPool, org: Uuid, channels: &[Uuid]) {
    sqlx::query(include_str!("../../../../load/channel-log.sql"))
        .bind(org)
        .bind(channels)
        .execute(pool)
        .await
        .unwrap();
}

pub(in crate::messages) async fn apply_migrations_after(pool: &PgPool, boundary: &str) {
    apply_migrations_matching(pool, |name| name > boundary).await;
}

pub(in crate::messages) async fn apply_migrations_matching(
    pool: &PgPool,
    matches: impl Fn(&str) -> bool,
) {
    let mut paths =
        std::fs::read_dir(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("migrations"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| matches(p.file_name().unwrap().to_str().unwrap()))
            .collect::<Vec<_>>();
    paths.sort();
    for path in paths {
        sqlx::raw_sql(&std::fs::read_to_string(path).unwrap())
            .execute(pool)
            .await
            .unwrap();
    }
}

pub(in crate::messages) async fn send(
    app: &Router,
    token: &str,
    channel_id: Uuid,
    value: Value,
) -> Response {
    request(
        app,
        "POST",
        &format!("/api/v1/channels/{channel_id}/messages"),
        token,
        value,
    )
    .await
}

pub(in crate::messages) async fn sent(
    app: &Router,
    token: &str,
    channel_id: Uuid,
    value: Value,
) -> Value {
    let response = send(app, token, channel_id, value).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    body(response).await
}

pub(in crate::messages) async fn list(
    app: &Router,
    token: &str,
    channel_id: Uuid,
    query: &str,
) -> Value {
    let response = request(
        app,
        "GET",
        &format!("/api/v1/channels/{channel_id}/messages{query}"),
        token,
        Value::Null,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let mut page = body(response).await;
    assert!(Uuid::parse_str(page["history_generation"].as_str().unwrap()).is_ok());
    page.as_object_mut().unwrap().remove("history_generation");
    let page_fields = page.as_object_mut().unwrap();
    let as_of_seq = page_fields.remove("as_of_seq").unwrap().as_i64().unwrap();
    let observed_seq = page_fields
        .remove("observed_seq")
        .unwrap()
        .as_i64()
        .unwrap();
    assert!(observed_seq >= as_of_seq);
    // This helper serves fixtures that compare pre-Reaction Message state with Send ACKs.
    page["messages"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .for_each(crate::test_support::strip_empty_reactions);
    page
}

pub(in crate::messages) fn message_id(message: &Value) -> Uuid {
    serde_json::from_value(message["id"].clone()).unwrap()
}

pub(super) async fn assert_error_code(response: Response, status: StatusCode, code: &str) {
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let actual = response.status();
    assert_eq!(
        (actual, body(response).await),
        (status, json!({"error": code}))
    );
}

pub(super) async fn create_dm(app: &Router, token: &str, peer: Uuid) -> Uuid {
    let response = request(
        app,
        "POST",
        "/api/v1/dms",
        token,
        json!({"member_id": peer}),
    )
    .await;
    let status = response.status();
    let data = body(response).await;
    assert_eq!(status, StatusCode::CREATED, "{data}");
    serde_json::from_value(data["id"].clone()).unwrap()
}

pub(super) fn assert_admission_unavailable(response: &Response) {
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let retry: u64 = response.headers()[header::RETRY_AFTER]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!((1..=5).contains(&retry));
}

pub(in crate::messages) async fn assert_error(response: Response, status: StatusCode) {
    assert_eq!(response.status(), status);
    assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let value = body(response).await;
    assert_eq!(value.as_object().unwrap().len(), 1);
    assert!(value["error"].is_string());
}

pub(in crate::messages) async fn concurrent_sends(
    app: &Router,
    token: &str,
    channels: &[Uuid],
    same_key: bool,
) -> Vec<Response> {
    let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(channels.len()));
    let key = Uuid::new_v4();
    let mut tasks = tokio::task::JoinSet::new();
    for &channel_id in channels {
        let app = app.clone();
        let token = token.to_owned();
        let barrier = barrier.clone();
        tasks.spawn(async move {
            barrier.wait().await;
            send(
                &app,
                &token,
                channel_id,
                input(if same_key { key } else { Uuid::new_v4() }, "concurrent"),
            )
            .await
        });
    }
    let mut responses = Vec::new();
    while let Some(response) = tasks.join_next().await {
        responses.push(response.unwrap());
    }
    responses
}

pub(in crate::messages) fn scoped_path(path: &str, token: &str) -> String {
    if path.starts_with("/api/v1/channels")
        || path.starts_with("/api/v1/dms")
        || path.starts_with("/api/v1/ws")
        || path == "/api/v1/message-authors"
    {
        let organization = token
            .split_once('.')
            .map(|(id, _)| id)
            .expect("test token must carry its Organization scope");
        path.replacen("/api/v1/", &format!("/api/v1/orgs/{organization}/"), 1)
    } else {
        path.to_owned()
    }
}

// Historical migrations are tested before schema upgrades; current handlers
// must only run after all later migrations have been applied.
pub(in crate::messages) async fn migrate_after(pool: &PgPool, version: &str) {
    apply_migrations_after(pool, version).await;
}
