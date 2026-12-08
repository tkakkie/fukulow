use super::*;
use crate::{
    AppState, ServeOptions,
    messages::{
        search::SearchEngine,
        tests::{body, channel, input, member, organization, request, sent},
    },
    test_support::{Gates, TestPools},
};
use axum::{Router, http::StatusCode, response::Response};
use serde_json::{Value, json};
use sqlx::PgPool;

mod failures;
mod races;
mod repair_cases;

pub(super) static AFTER_SNAPSHOT: Gates<Uuid> = Gates::new();
pub(super) static AFTER_EXTRAS_PAGE: Gates<Uuid> = Gates::new();
pub(super) static PAGE_RETRY: Gates<Uuid> = Gates::new();
pub(super) static AFTER_MISSING_MESSAGE: Gates<Uuid> = Gates::new();
pub(super) static AFTER_INSERT_BATCH: Gates<Uuid> = Gates::new();
pub(super) static BEFORE_LOCK: Gates<Uuid> = Gates::new();
pub(super) static AFTER_LOCK: Gates<Uuid> = Gates::new();
pub(super) static AFTER_DELETE: Gates<Uuid> = Gates::new();
pub(super) static BEFORE_FINAL_VERIFY: Gates<Uuid> = Gates::new();
pub(super) static UNCONFIRMED_COMMIT: Gates<Uuid> = Gates::new();

struct Fixture {
    pools: TestPools,
    org: Uuid,
    channel: Uuid,
    actor: Uuid,
    token: String,
    app: Router,
}

impl Fixture {
    async fn new(pool: PgPool) -> Self {
        let pool = crate::test_support::with_connection_budget(&pool, 14);
        let pools = TestPools::new(pool).await;
        let org = organization(&pools.admin).await;
        let actor = Uuid::new_v4();
        let token = member(&pools.admin, org, actor).await;
        let public = Uuid::new_v4();
        channel(&pools.admin, org, public, actor, false).await;
        let app = crate::app(
            AppState::with_test_pool(pools.app.clone()),
            ServeOptions {
                delete_writes: true,
                reaction_writes: true,
                search_engine: SearchEngine::with_test_burst(100).unwrap(),
                ..Default::default()
            },
        );
        Self {
            pools,
            org,
            channel: public,
            actor,
            token,
            app,
        }
    }

    async fn post(&self, channel: Uuid, text: &str) -> Value {
        sent(&self.app, &self.token, channel, input(Uuid::new_v4(), text)).await
    }

    async fn edit(&self, msg: &Value, text: &str) -> StatusCode {
        self.edit_response(msg, text).await.status()
    }

    async fn edit_response(&self, msg: &Value, text: &str) -> Response {
        request(
            &self.app,
            "POST",
            &format!(
                "/api/v1/channels/{}/messages/{}/edit",
                msg["channel_id"].as_str().unwrap(),
                id(msg)
            ),
            &self.token,
            json!({"operation_id":Uuid::new_v4(),"expected_version":msg["version"],"body":text}),
        )
        .await
    }

    async fn delete(&self, msg: &Value) -> StatusCode {
        request(
            &self.app,
            "POST",
            &format!(
                "/api/v1/channels/{}/messages/{}/delete",
                msg["channel_id"].as_str().unwrap(),
                id(msg)
            ),
            &self.token,
            json!({"operation_id":Uuid::new_v4(),"expected_version":msg["version"]}),
        )
        .await
        .status()
    }

    async fn dm(&self) -> Uuid {
        let peer = Uuid::new_v4();
        member(&self.pools.admin, self.org, peer).await;
        let response = request(
            &self.app,
            "POST",
            "/api/v1/dms",
            &self.token,
            json!({"member_id":peer}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::CREATED);
        id(&body(response).await)
    }

    async fn extra(&self, msg: &Value, term: &str) {
        extra(&self.pools.admin, self.org, id(msg), term).await;
    }

    async fn remove(&self, msg: &Value, term: &str) {
        assert_eq!(
            sqlx::query("DELETE FROM public.message_search_terms WHERE organization_id=$1 AND message_id=$2 AND term=$3")
                .bind(self.org).bind(id(msg)).bind(term).execute(&self.pools.admin).await.unwrap().rows_affected(), 1
        );
    }

    async fn rows(&self) -> Vec<(Uuid, Uuid, String, String, String)> {
        rows(&self.pools.admin, self.org).await
    }
}

fn id(msg: &Value) -> Uuid {
    serde_json::from_value(msg["id"].clone()).unwrap()
}

async fn extra(pool: &PgPool, org: Uuid, id: Uuid, term: &str) {
    assert_eq!(
        sqlx::query(
            "INSERT INTO public.message_search_terms
        SELECT organization_id, channel_id, $3, created_at, id FROM public.messages
        WHERE organization_id=$1 AND id=$2"
        )
        .bind(org)
        .bind(id)
        .bind(term)
        .execute(pool)
        .await
        .unwrap()
        .rows_affected(),
        1
    );
}

async fn rows(pool: &PgPool, org: Uuid) -> Vec<(Uuid, Uuid, String, String, String)> {
    sqlx::query_as(
        "SELECT channel_id, message_id, term, created_at::text, xmin::text
        FROM public.message_search_terms WHERE organization_id=$1 ORDER BY 1,2,3,4",
    )
    .bind(org)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn fixed(pool: &PgPool, org: Uuid) -> Changes {
    let RepairOutcome::Verified {
        changes,
        failures,
        report,
    } = repair(pool, org).await.unwrap()
    else {
        panic!("expected verified repair");
    };
    assert_eq!(failures, Failures::default());
    assert!(report.consistent(), "{report:?}");
    changes
}
