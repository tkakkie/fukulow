use super::{
    authors::{deactivate, grant, revoke, role},
    reaction_writes::{error, snapshot},
    reactions::seed_reaction,
    *,
};
use crate::{
    auth::SessionFirstOrganizationAuth, messages::reactions::member_handlers::list_reactors,
    test_support::TestPools,
};
use axum::http::Uri;

const THUMBS_PATH: &str = "%F0%9F%91%8D/members";
const MISSING: &str = "channel not found";

struct Fixture {
    pool: PgPool,
    state: AppState,
    app: Router,
    org: Uuid,
    author: Uuid,
    token: String,
    channel: Uuid,
    message: Uuid,
}

impl Fixture {
    async fn new(pool: PgPool) -> Self {
        let TestPools { admin, app } = TestPools::new(pool).await;
        let org = organization(&admin).await;
        let author = Uuid::from_u128(1000);
        let token = member(&admin, org, author).await;
        let public = Uuid::new_v4();
        channel(&admin, org, public, author, false).await;
        let state = AppState::for_test(app).await;
        let app = crate::app(state.clone(), Default::default());
        let message = seed_message(&app, &admin, org, &token, public, author).await;
        Self {
            pool: admin,
            state,
            app,
            org,
            author,
            token,
            channel: public,
            message,
        }
    }

    async fn seed_message(&self, channel: Uuid, reactor: Uuid) -> Uuid {
        seed_message(
            &self.app,
            &self.pool,
            self.org,
            &self.token,
            channel,
            reactor,
        )
        .await
    }

    async fn member(&self) -> (Uuid, String) {
        let id = Uuid::new_v4();
        (id, member(&self.pool, self.org, id).await)
    }

    async fn dm(&self, peer: Uuid) -> Uuid {
        let response = request(
            &self.app,
            "POST",
            "/api/v1/dms",
            &self.token,
            json!({"member_id":peer}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::CREATED);
        serde_json::from_value(body(response).await["id"].clone()).unwrap()
    }

    async fn list(&self, token: &str, suffix: &str) -> Response {
        get(
            &self.app,
            token,
            self.org,
            self.channel,
            self.message,
            suffix,
        )
        .await
    }
}

async fn seed_message(
    app: &Router,
    pool: &PgPool,
    org: Uuid,
    token: &str,
    channel: Uuid,
    reactor: Uuid,
) -> Uuid {
    let message = sent(
        app,
        token,
        channel,
        input(Uuid::new_v4(), "Reaction target"),
    )
    .await;
    seed_reaction(pool, org, channel, &message, reactor, "👍").await;
    serde_json::from_value(message["id"].clone()).unwrap()
}

async fn get(
    app: &Router,
    token: &str,
    org: Uuid,
    channel: Uuid,
    message: Uuid,
    suffix: &str,
) -> Response {
    request(
        app,
        "GET",
        &format!("/api/v1/orgs/{org}/channels/{channel}/messages/{message}/reactions/{suffix}"),
        token,
        Value::Null,
    )
    .await
}

async fn page(response: Response) -> Value {
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let status = response.status();
    let value = body(response).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    value
}

#[fukulow_test::test]
async fn private_nonmember(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (_, token) = f.member().await;
    let private = Uuid::new_v4();
    channel(&f.pool, f.org, private, f.author, true).await;
    let message = f.seed_message(private, f.author).await;
    let list = async |token, suffix| get(&f.app, token, f.org, private, message, suffix).await;
    assert_eq!(
        page(list(&f.token, THUMBS_PATH).await).await["members"][0]["id"],
        json!(f.author)
    );
    for suffix in [THUMBS_PATH, "unknown/members"] {
        error(list(&token, suffix).await, StatusCode::NOT_FOUND, MISSING).await;
    }
    sqlx::query("UPDATE messages SET deleted=true WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(message)
        .execute(&f.pool)
        .await
        .unwrap();
    error(
        list(&f.token, THUMBS_PATH).await,
        StatusCode::CONFLICT,
        "message_deleted",
    )
    .await;
    for suffix in [THUMBS_PATH, "unknown/members"] {
        error(list(&token, suffix).await, StatusCode::NOT_FOUND, MISSING).await;
    }
}

#[fukulow_test::test]
async fn guest_grant(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (guest, token) = f.member().await;
    role(&f.pool, f.org, guest, "guest").await;
    let path = THUMBS_PATH;
    error(f.list(&token, path).await, StatusCode::NOT_FOUND, MISSING).await;
    grant(&f.pool, f.org, f.channel, guest).await;
    let page = page(f.list(&token, path).await).await;
    assert_eq!(
        page["members"],
        json!([{"id":f.author,"name":"Member","deactivated":false}])
    );
}

#[fukulow_test::test]
async fn revoked_grant(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (guest, token) = f.member().await;
    role(&f.pool, f.org, guest, "guest").await;
    grant(&f.pool, f.org, f.channel, guest).await;
    let path = format!("{THUMBS_PATH}?cursor={}", Uuid::nil());
    assert_eq!(
        page(f.list(&token, &path).await).await["members"][0]["id"],
        json!(f.author)
    );
    revoke(&f.pool, f.org, f.channel, guest).await;
    error(f.list(&token, &path).await, StatusCode::NOT_FOUND, MISSING).await;
}

#[fukulow_test::test]
async fn foreign_organization(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let outsider_org = organization(&f.pool).await;
    let outsider_id = Uuid::new_v4();
    let outsider = member(&f.pool, outsider_org, outsider_id).await;
    let path = THUMBS_PATH;
    error(
        f.list(&outsider, path).await,
        StatusCode::NOT_FOUND,
        "organization_unavailable",
    )
    .await;
    error(
        get(&f.app, &outsider, outsider_org, f.channel, f.message, path).await,
        StatusCode::NOT_FOUND,
        MISSING,
    )
    .await;
    channel(&f.pool, outsider_org, f.channel, outsider_id, false).await;
    error(
        get(&f.app, &outsider, outsider_org, f.channel, f.message, path).await,
        StatusCode::NOT_FOUND,
        MISSING,
    )
    .await;
}

#[fukulow_test::test]
async fn wrong_channel_message(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let other = Uuid::new_v4();
    channel(&f.pool, f.org, other, f.author, false).await;
    for (channel, message) in [(other, f.message), (f.channel, Uuid::new_v4())] {
        error(
            get(&f.app, &f.token, f.org, channel, message, "unknown/members").await,
            StatusCode::NOT_FOUND,
            MISSING,
        )
        .await;
    }
}

#[fukulow_test::test]
async fn ended_session_before_input(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let path = THUMBS_PATH;
    page(f.list(&f.token, path).await).await;
    sqlx::query("DELETE FROM account_sessions WHERE token_hash=$1")
        .bind(Sha256::digest(f.token.as_bytes()).to_vec())
        .execute(&f.pool)
        .await
        .unwrap();
    for suffix in [path, &format!("{THUMBS_PATH}?cursor=invalid")] {
        error(
            f.list(&f.token, suffix).await,
            StatusCode::UNAUTHORIZED,
            "invalid credentials",
        )
        .await;
    }
}

#[fukulow_test::test]
async fn inactive_and_stale_membership(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (viewer, token) = f.member().await;
    let auth = membership::captured_auth(&f.pool, &token).await;
    let path = THUMBS_PATH;
    page(f.list(&token, path).await).await;
    deactivate(&f.pool, f.org, viewer, false).await;
    error(
        f.list(&token, path).await,
        StatusCode::NOT_FOUND,
        "organization_unavailable",
    )
    .await;
    error(
        f.list(&token, &format!("{path}?cursor=invalid")).await,
        StatusCode::BAD_REQUEST,
        "invalid input",
    )
    .await;
    deactivate(&f.pool, f.org, viewer, true).await;
    let stale = list_reactors(
        State(f.state.clone()),
        SessionFirstOrganizationAuth(Some(auth)),
        Ok(Path((f.org, f.channel, f.message, "👍".into()))),
        Query::try_from_uri(&Uri::from_static("/")),
    )
    .await
    .unwrap_err();
    error(
        stale.into_response(),
        StatusCode::NOT_FOUND,
        "organization_unavailable",
    )
    .await;
    page(f.list(&token, path).await).await;
}

#[fukulow_test::test]
async fn dm_nonparticipant(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (peer, peer_token) = f.member().await;
    let (_, outsider) = f.member().await;
    let dm = f.dm(peer).await;
    let message = f.seed_message(dm, f.author).await;
    let list = async |token| get(&f.app, token, f.org, dm, message, THUMBS_PATH).await;
    error(list(&outsider).await, StatusCode::NOT_FOUND, MISSING).await;
    assert_eq!(
        page(list(&peer_token).await).await["members"][0]["id"],
        json!(f.author)
    );
}

#[fukulow_test::test]
async fn dm_peer_loss(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (peer, peer_token) = f.member().await;
    let dm = f.dm(peer).await;
    let message = f.seed_message(dm, peer).await;
    let list = async |token| get(&f.app, token, f.org, dm, message, THUMBS_PATH).await;
    deactivate(&f.pool, f.org, peer, false).await;
    assert_eq!(
        page(list(&f.token).await).await["members"],
        json!([{"id":peer,"name":"Member","deactivated":true}])
    );
    deactivate(&f.pool, f.org, peer, true).await;
    assert_eq!(
        page(list(&f.token).await).await["members"],
        json!([{"id":peer,"name":"Member","deactivated":false}])
    );
    error(list(&peer_token).await, StatusCode::NOT_FOUND, MISSING).await;
}

#[fukulow_test::test]
async fn archive_with_disabled_writes(pool: PgPool) {
    let f = Fixture::new(pool).await;
    role(&f.pool, f.org, f.author, "owner").await;
    let base = format!("/api/v1/channels/{}", f.channel);
    let archive = request(&f.app, "PATCH", &base, &f.token, json!({"archived":true})).await;
    assert_eq!(archive.status(), StatusCode::NO_CONTENT);
    let before = snapshot(&f.pool, f.org, f.channel).await;
    let page = page(f.list(&f.token, THUMBS_PATH).await).await;
    assert_eq!(page["members"][0]["id"], json!(f.author));
    let history = request(
        &f.app,
        "GET",
        &format!("{base}/messages"),
        &f.token,
        Value::Null,
    )
    .await;
    assert_eq!(history.status(), StatusCode::OK);
    assert_eq!(
        body(history).await["messages"][0]["reactions"],
        json!([{"emoji":"👍","count":1}])
    );
    let events = request(
        &f.app,
        "GET",
        &format!("{base}/events?after_seq=0"),
        &f.token,
        Value::Null,
    )
    .await;
    assert_eq!(events.status(), StatusCode::OK);
    assert_eq!(body(events).await["events"][1]["kind"], "reaction");
    let write = request(
        &f.app,
        "POST",
        &format!("{base}/messages/{}/reactions", f.message),
        &f.token,
        Value::Null,
    )
    .await;
    error(
        write,
        StatusCode::SERVICE_UNAVAILABLE,
        "reaction_writes_disabled",
    )
    .await;
    assert_eq!(snapshot(&f.pool, f.org, f.channel).await, before);
}

#[fukulow_test::test]
async fn tombstone_before_emoji(pool: PgPool) {
    let f = Fixture::new(pool).await;
    // A heart without the catalog's variation selector is a different value.
    let unknown = "%E2%9D%A4/members";
    error(
        f.list(&f.token, unknown).await,
        StatusCode::UNPROCESSABLE_ENTITY,
        "emoji_unknown",
    )
    .await;
    let empty = page(f.list(&f.token, "%E2%9D%A4%EF%B8%8F/members").await).await;
    assert_eq!(empty, json!({"members":[],"next_cursor":null}));
    sqlx::query("UPDATE messages SET deleted=true WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(f.message)
        .execute(&f.pool)
        .await
        .unwrap();
    for suffix in [unknown, THUMBS_PATH] {
        error(
            f.list(&f.token, suffix).await,
            StatusCode::CONFLICT,
            "message_deleted",
        )
        .await;
    }
}

#[fukulow_test::test]
async fn bounded_member_pages(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let mut expected = vec![f.author];
    for n in (0..100).rev() {
        let id = Uuid::from_u128(n);
        member(&f.pool, f.org, id).await;
        seed_reaction(
            &f.pool,
            f.org,
            f.channel,
            &json!({"id":f.message}),
            id,
            "👍",
        )
        .await;
        expected.push(id);
    }
    expected.sort_unstable();
    let (other, _) = f.member().await;
    seed_reaction(
        &f.pool,
        f.org,
        f.channel,
        &json!({"id":f.message}),
        other,
        "😮",
    )
    .await;
    f.seed_message(f.channel, other).await;

    let path = THUMBS_PATH;
    let first = page(f.list(&f.token, path).await).await;
    assert_eq!(first["members"].as_array().unwrap().len(), 50);
    assert_eq!(first["next_cursor"], json!(expected[49]));

    let renamed = expected[50];
    deactivate(&f.pool, f.org, renamed, false).await;
    sqlx::query("UPDATE users SET name='Retained name' WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(renamed)
        .execute(&f.pool)
        .await
        .unwrap();
    let second_path = format!("{path}?cursor={}", first["next_cursor"].as_str().unwrap());
    let second = page(f.list(&f.token, &second_path).await).await;
    assert_eq!(second["members"].as_array().unwrap().len(), 50);
    assert_eq!(second["next_cursor"], json!(expected[99]));
    assert_eq!(
        second["members"][0],
        json!({"id":renamed,"name":"Retained name","deactivated":true})
    );
    let last_path = format!("{path}?cursor={}", second["next_cursor"].as_str().unwrap());
    let last = page(f.list(&f.token, &last_path).await).await;
    assert_eq!(last["members"].as_array().unwrap().len(), 1);
    assert!(last["next_cursor"].is_null());
    let ids: Vec<Value> = [&first, &second, &last]
        .into_iter()
        .flat_map(|page| page["members"].as_array().unwrap())
        .map(|reactor| reactor["id"].clone())
        .collect();
    assert_eq!(json!(ids), json!(expected));
}
