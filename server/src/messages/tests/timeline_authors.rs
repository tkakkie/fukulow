use super::{
    authors::{deactivate, grant, revoke, role},
    history::pause_page_snapshot,
    *,
};
use crate::test_support::TestPools;

async fn timeline(app: &Router, token: &str, channel: Uuid, query: &str) -> Response {
    request(
        app,
        "GET",
        &format!("/api/v1/channels/{channel}/timeline{query}"),
        token,
        Value::Null,
    )
    .await
}

async fn page(response: Response) -> Value {
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    body(response).await
}

async fn channel_denial(response: Response) {
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(body(response).await, json!({"error":"channel not found"}));
}

fn identity(author: Uuid, deactivated: bool) -> Value {
    json!({"id":author,"name":"Member","deactivated":deactivated})
}

#[fukulow_test::test]
async fn denies_private_nonmembers(pool: PgPool) {
    let pools = TestPools::new(pool).await;
    let (_, org, author, _, author_token) = fixture(&pools.admin).await;
    let reader = member(&pools.admin, org, Uuid::new_v4()).await;
    let private = Uuid::new_v4();
    channel(&pools.admin, org, private, author, true).await;
    let app = router(&pools.app).await;
    sent(
        &app,
        &author_token,
        private,
        input(Uuid::new_v4(), "private"),
    )
    .await;

    let control = page(timeline(&app, &author_token, private, "").await).await;
    assert_eq!(
        control["authors"]["identities"],
        json!([identity(author, false)])
    );
    channel_denial(timeline(&app, &reader, private, "").await).await;
    pools.app.close().await;
}

#[fukulow_test::test]
async fn denies_revoked_grants(pool: PgPool) {
    let pools = TestPools::new(pool).await;
    let (_, org, author, _, author_token) = fixture(&pools.admin).await;
    let reader = Uuid::new_v4();
    let token = member(&pools.admin, org, reader).await;
    let private = Uuid::new_v4();
    channel(&pools.admin, org, private, author, true).await;
    grant(&pools.admin, org, private, reader).await;
    let app = router(&pools.app).await;
    sent(
        &app,
        &author_token,
        private,
        input(Uuid::new_v4(), "private"),
    )
    .await;

    let control = page(timeline(&app, &token, private, "").await).await;
    assert_eq!(
        control["authors"]["identities"],
        json!([identity(author, false)])
    );
    revoke(&pools.admin, org, private, reader).await;
    channel_denial(timeline(&app, &token, private, "").await).await;
    pools.app.close().await;
}

#[fukulow_test::test]
async fn preserves_guest_directory_bounds(pool: PgPool) {
    let pools = TestPools::new(pool).await;
    let (_, org, author, public, author_token) = fixture(&pools.admin).await;
    let guest = Uuid::new_v4();
    let token = member(&pools.admin, org, guest).await;
    role(&pools.admin, org, guest, "guest").await;
    let hidden = Uuid::new_v4();
    let hidden_token = member(&pools.admin, org, hidden).await;
    let private = Uuid::new_v4();
    channel(&pools.admin, org, private, hidden, true).await;
    let app = router(&pools.app).await;
    sent(
        &app,
        &hidden_token,
        private,
        input(Uuid::new_v4(), "hidden"),
    )
    .await;
    sent(&app, &author_token, public, input(Uuid::new_v4(), "public")).await;

    channel_denial(timeline(&app, &token, public, "").await).await;
    grant(&pools.admin, org, public, guest).await;
    let visible = page(timeline(&app, &token, public, "").await).await;
    assert_eq!(
        visible["authors"]["identities"],
        json!([identity(author, false)])
    );
    let directory = request(
        &app,
        "GET",
        &format!("/api/v1/orgs/{org}/members"),
        &token,
        Value::Null,
    )
    .await;
    assert_eq!(directory.status(), StatusCode::OK);
    let directory = body(directory).await;
    assert_eq!(directory["members"].as_array().unwrap().len(), 1);
    assert_eq!(directory["members"][0]["id"], json!(guest));
    pools.app.close().await;
}

#[fukulow_test::test]
async fn scopes_identities_to_organization(pool: PgPool) {
    let pools = TestPools::new(pool).await;
    let (_, _, author, local, token) = fixture(&pools.admin).await;
    let (_, foreign_org, foreign_author, foreign, foreign_token) = fixture(&pools.admin).await;
    let same_id_token = member(&pools.admin, foreign_org, author).await;
    sqlx::query("UPDATE users SET name='Foreign' WHERE organization_id=$1 AND id=$2")
        .bind(foreign_org)
        .bind(author)
        .execute(&pools.admin)
        .await
        .unwrap();
    channel(&pools.admin, foreign_org, local, foreign_author, false).await;
    let app = router(&pools.app).await;
    sent(&app, &token, local, input(Uuid::new_v4(), "local")).await;
    sent(
        &app,
        &foreign_token,
        local,
        input(Uuid::new_v4(), "foreign"),
    )
    .await;
    sent(
        &app,
        &same_id_token,
        foreign,
        input(Uuid::new_v4(), "same id"),
    )
    .await;

    let local_page = page(timeline(&app, &token, local, "").await).await;
    assert_eq!(
        local_page["authors"]["identities"],
        json!([identity(author, false)])
    );
    let control = page(timeline(&app, &foreign_token, local, "").await).await;
    assert_eq!(
        control["authors"]["identities"],
        json!([identity(foreign_author, false)])
    );
    channel_denial(timeline(&app, &token, foreign, "").await).await;
    pools.app.close().await;
}

#[fukulow_test::test]
async fn timeline_authors_cover_distinct_page_senders_including_departed(pool: PgPool) {
    let pools = TestPools::new(pool).await;
    let (_, org, departed, _, departed_token) = fixture(&pools.admin).await;
    let reader = Uuid::new_v4();
    let token = member(&pools.admin, org, reader).await;
    let private = Uuid::new_v4();
    channel(&pools.admin, org, private, reader, true).await;
    grant(&pools.admin, org, private, departed).await;
    let app = router(&pools.app).await;
    sent(&app, &token, private, input(Uuid::new_v4(), "older")).await;
    sent(
        &app,
        &departed_token,
        private,
        input(Uuid::new_v4(), "main"),
    )
    .await;
    sent(
        &app,
        &departed_token,
        private,
        topics::topic_input(Uuid::new_v4(), "Topic"),
    )
    .await;
    revoke(&pools.admin, org, private, departed).await;

    let latest = page(timeline(&app, &token, private, "?limit=2").await).await;
    assert_eq!(latest["has_more"], true);
    assert_eq!(latest["items"][0]["message"]["sender"], json!(departed));
    assert_eq!(
        latest["items"][1]["topic"]["latest_message"]["sender"],
        json!(departed)
    );
    assert_eq!(
        latest["authors"]["identities"],
        json!([identity(departed, false)])
    );
    deactivate(&pools.admin, org, departed, false).await;
    let inactive = page(timeline(&app, &token, private, "?limit=2").await).await;
    assert_eq!(
        inactive["authors"]["identities"],
        json!([identity(departed, true)])
    );
    let older = page(timeline(&app, &token, private, "?as_of_seq=3&before_position=2").await).await;
    assert_eq!(
        older["authors"]["identities"],
        json!([identity(reader, false)])
    );
    pools.app.close().await;
}

#[fukulow_test::test]
async fn dm_authors_match_page_senders(pool: PgPool) {
    let pools = TestPools::new(pool).await;
    let (_, org, reader, public, token) = fixture(&pools.admin).await;
    let peer = Uuid::new_v4();
    let peer_token = member(&pools.admin, org, peer).await;
    let outsider = member(&pools.admin, org, Uuid::new_v4()).await;
    let app = router(&pools.app).await;
    let opened = request(
        &app,
        "POST",
        "/api/v1/dms",
        &token,
        json!({"member_id":peer}),
    )
    .await;
    assert_eq!(opened.status(), StatusCode::CREATED);
    let dm: Uuid = serde_json::from_value(body(opened).await["id"].clone()).unwrap();
    sent(&app, &token, dm, input(Uuid::new_v4(), "older")).await;
    sent(&app, &peer_token, dm, input(Uuid::new_v4(), "latest")).await;
    sent(&app, &outsider, public, input(Uuid::new_v4(), "elsewhere")).await;

    let mut participants = [reader, peer];
    participants.sort_unstable();
    let full = page(timeline(&app, &token, dm, "").await).await;
    assert_eq!(
        full["authors"]["identities"],
        json!(participants.map(|id| identity(id, false)))
    );
    let latest = page(timeline(&app, &token, dm, "?limit=1").await).await;
    assert_eq!(latest["has_more"], true);
    assert_eq!(latest["items"][0]["message"]["sender"], json!(peer));
    assert_eq!(
        latest["authors"]["identities"],
        json!([identity(peer, false)])
    );
    channel_denial(timeline(&app, &outsider, dm, "").await).await;
    pools.app.close().await;
}

#[fukulow_test::test]
async fn timeline_authors_share_the_page_snapshot(pool: PgPool) {
    use std::time::Duration;

    let pools = TestPools::new(pool).await;
    let (_, org, author, public, author_token) = fixture(&pools.admin).await;
    let token = member(&pools.admin, org, Uuid::new_v4()).await;
    let app = router(&pools.app).await;
    sent(
        &app,
        &author_token,
        public,
        input(Uuid::new_v4(), "history"),
    )
    .await;

    let gate = pause_page_snapshot(public);
    let read = timeline(&app, &token, public, "");
    tokio::pin!(read);
    tokio::select! {
        _ = &mut read => panic!("page did not pause inside its snapshot"),
        () = gate.entered() => {},
    }
    tokio::time::timeout(
        Duration::from_secs(5),
        deactivate(&pools.admin, org, author, false),
    )
    .await
    .unwrap();
    gate.release();
    assert_eq!(
        page(read.await).await["authors"]["identities"],
        json!([identity(author, false)])
    );
    let fresh = page(timeline(&app, &token, public, "").await).await;
    assert_eq!(
        fresh["authors"]["identities"],
        json!([identity(author, true)])
    );
    pools.app.close().await;
}
