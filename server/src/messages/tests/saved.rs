use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::Response,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use tower::ServiceExt;
use uuid::Uuid;

use super::{
    authors::{deactivate, grant, revoke, role},
    membership::captured_auth,
    support::{
        assert_error_code as error, channel, create_dm, input, member, message_id as id,
        organization, request, sent,
    },
};
use crate::{
    AppState,
    test_support::{TestPools, http::body},
};

mod access;
mod limits;
mod races;
mod state;

struct Fixture {
    pools: TestPools,
    state: AppState,
    app: Router,
    org: Uuid,
    author: Uuid,
    token: String,
    public: Uuid,
}

impl Fixture {
    async fn new(pool: PgPool) -> Self {
        let pools = TestPools::new(pool).await;
        let org = organization(&pools.admin).await;
        let author = Uuid::new_v4();
        let token = member(&pools.admin, org, author).await;
        role(&pools.admin, org, author, "owner").await;
        let public = Uuid::new_v4();
        channel(&pools.admin, org, public, author, false).await;
        let state = AppState::with_test_pool(pools.app.clone());
        let app = crate::app(
            state.clone(),
            crate::ServeOptions {
                delete_writes: true,
                ..Default::default()
            },
        );
        Self {
            pools,
            state,
            app,
            org,
            author,
            token,
            public,
        }
    }

    async fn member(&self, member_role: &str) -> (Uuid, String) {
        let actor = Uuid::new_v4();
        let token = member(&self.pools.admin, self.org, actor).await;
        role(&self.pools.admin, self.org, actor, member_role).await;
        (actor, token)
    }

    async fn channel(&self, private: bool) -> Uuid {
        let id = Uuid::new_v4();
        channel(&self.pools.admin, self.org, id, self.author, private).await;
        id
    }

    async fn post(&self, channel: Uuid, text: &str) -> Value {
        sent(&self.app, &self.token, channel, input(Uuid::new_v4(), text)).await
    }

    async fn grant(&self, channel: Uuid, actor: Uuid) {
        grant(&self.pools.admin, self.org, channel, actor).await;
    }

    async fn revoke(&self, channel: Uuid, actor: Uuid) {
        revoke(&self.pools.admin, self.org, channel, actor).await;
    }

    fn personal(&self, suffix: &str) -> String {
        personal(self.org, suffix)
    }

    fn target(&self, channel: Uuid, message: Uuid) -> String {
        target(self.org, channel, message)
    }

    async fn save(&self, token: &str, channel: Uuid, message: Uuid) {
        no_content(call(&self.app, "PUT", &self.target(channel, message), token).await).await;
    }

    async fn unsave(&self, token: &str, channel: Uuid, message: Uuid) {
        no_content(call(&self.app, "DELETE", &self.target(channel, message), token).await).await;
    }

    async fn clear(&self, token: &str, removed: i64) {
        let response = call(&self.app, "DELETE", &self.personal("/unavailable"), token).await;
        assert_eq!(ok(response).await, json!({"removed": removed}));
    }

    async fn page(&self, token: &str, cursor: &str) -> Value {
        ok(call(&self.app, "GET", &self.personal(cursor), token).await).await
    }

    async fn view(&self, token: &str, visible: &[Uuid], unavailable: i64) -> Value {
        let page = self.page(token, "").await;
        assert_eq!(items(&page), visible);
        assert_eq!(page["next_cursor"], Value::Null);
        assert_eq!(page["unavailable_count"], unavailable);
        let ids = ok(call(&self.app, "GET", &self.personal("/ids"), token).await).await;
        assert_eq!(
            ids,
            json!({"message_ids": visible, "unavailable_count": unavailable})
        );
        page
    }

    async fn rows(&self, actor: Uuid) -> Vec<Uuid> {
        sqlx::query_scalar("SELECT message_id FROM saved_messages WHERE organization_id=$1 AND member_id=$2 ORDER BY message_id")
            .bind(self.org).bind(actor).fetch_all(&self.pools.admin).await.unwrap()
    }

    async fn deny_save(
        &self,
        actor: Uuid,
        token: &str,
        channel: Uuid,
        message: Uuid,
        status: StatusCode,
        code: &str,
    ) {
        let before = self.rows(actor).await;
        error(
            call(&self.app, "PUT", &self.target(channel, message), token).await,
            status,
            code,
        )
        .await;
        assert_eq!(self.rows(actor).await, before);
    }

    async fn mutate(&self, channel: Uuid, message: Uuid, action: &str, extra: Value) -> Value {
        ok(request(
            &self.app,
            "POST",
            &format!("/api/v1/channels/{channel}/messages/{message}/{action}"),
            &self.token,
            extra,
        )
        .await)
        .await
    }
}

fn personal(org: Uuid, suffix: &str) -> String {
    format!("/api/v1/orgs/{org}/me/saved-messages{suffix}")
}

fn target(org: Uuid, channel: Uuid, message: Uuid) -> String {
    format!("/api/v1/orgs/{org}/channels/{channel}/messages/{message}/saved")
}

async fn call(app: &Router, method: &str, path: &str, token: &str) -> Response {
    let mut request = Request::builder().method(method).uri(path);
    if !token.is_empty() {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    app.clone()
        .oneshot(request.body(Body::empty()).unwrap())
        .await
        .unwrap()
}

async fn no_content(response: Response) {
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert!(to_bytes(response.into_body(), 1).await.unwrap().is_empty());
}

async fn ok(response: Response) -> Value {
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let status = response.status();
    let value = body(response).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    value
}

fn items(page: &Value) -> Vec<Uuid> {
    page["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| id(&item["message"]))
        .collect()
}

fn no_disclosure(page: &Value, message: &Value) {
    let text = page.to_string();
    for field in ["id", "body", "channel_id"] {
        assert!(
            !text.contains(message[field].as_str().unwrap()),
            "{field}: {text}"
        );
    }
}
