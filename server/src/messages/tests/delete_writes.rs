use super::*;
use axum::response::Response;
use fukulow_api::MessageMutationResponse;

mod denials;
mod plans;
mod projections;
mod races;
mod retry;

struct Fixture {
    pool: PgPool,
    state: AppState,
    app: Router,
    org: Uuid,
    actor: Uuid,
    token: String,
    channel: Uuid,
}

impl Fixture {
    async fn new(pool: PgPool) -> Self {
        let pool = crate::test_support::with_connection_budget(&pool, 12);
        let org = organization(&pool).await;
        let actor = Uuid::new_v4();
        let token = member(&pool, org, actor).await;
        let id = Uuid::new_v4();
        channel(&pool, org, id, actor, false).await;
        let state = AppState::for_test(pool.clone()).await;
        let app = enabled(state.clone());
        Self {
            pool,
            state,
            app,
            org,
            actor,
            token,
            channel: id,
        }
    }

    async fn root(&self) -> Value {
        sent(
            &self.app,
            &self.token,
            self.channel,
            input(Uuid::new_v4(), "root needle"),
        )
        .await
    }

    async fn member(&self) -> (Uuid, String) {
        let id = Uuid::new_v4();
        (id, member(&self.pool, self.org, id).await)
    }

    async fn delete(&self, message: &Value, input: &Value) -> Response {
        delete(
            &self.app,
            &self.token,
            self.channel,
            uuid(&message["id"]),
            input.clone(),
        )
        .await
    }

    async fn snapshot(&self) -> Value {
        snapshot(&self.pool, self.org).await
    }
}

fn enabled(state: AppState) -> Router {
    crate::app(
        state,
        crate::ServeOptions {
            delete_writes: true,
            reaction_writes: true,
            search_engine: crate::messages::search::SearchEngine::with_test_burst(100).unwrap(),
            ..Default::default()
        },
    )
}

fn uuid(value: &Value) -> Uuid {
    serde_json::from_value(value.clone()).unwrap()
}

fn intent(message: &Value) -> Value {
    json!({"operation_id":Uuid::new_v4(), "expected_version":message["version"]})
}

async fn delete(app: &Router, token: &str, channel: Uuid, message: Uuid, input: Value) -> Response {
    request(
        app,
        "POST",
        &format!("/api/v1/channels/{channel}/messages/{message}/delete"),
        token,
        input,
    )
    .await
}

async fn deleted(response: Response) -> MessageMutationResponse {
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let status = response.status();
    let payload = body(response).await;
    assert_eq!(status, StatusCode::OK, "{payload}");
    let outcome: MessageMutationResponse = serde_json::from_value(payload.clone()).unwrap();
    assert!(outcome.outcome_deleted);
    assert!(outcome.message.deleted);
    for field in [
        "body",
        "mentions",
        "edited_at",
        "reactions",
        "my_reactions",
        "reactions_version",
    ] {
        assert!(payload["message"].get(field).is_none(), "{payload}");
    }
    outcome
}

async fn error(response: Response, status: StatusCode, code: &str) {
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let actual = response.status();
    assert_eq!(
        (actual, body(response).await),
        (status, json!({"error":code}))
    );
}

async fn snapshot(pool: &PgPool, org: Uuid) -> Value {
    sqlx::query_scalar(r#"
        SELECT jsonb_build_object(
            'counter',(SELECT jsonb_agg(s ORDER BY channel_id) FROM channel_message_sequences s WHERE organization_id=$1),
            'messages',(SELECT jsonb_agg(m ORDER BY channel_id,seq) FROM messages m WHERE organization_id=$1),
            'topics',(SELECT jsonb_agg(t ORDER BY id) FROM topics t WHERE organization_id=$1),
            'log',(SELECT jsonb_agg(l ORDER BY channel_id,event_seq) FROM channel_log l WHERE organization_id=$1),
            'receipts',(SELECT jsonb_agg(r ORDER BY actor,operation_id) FROM operation_receipts r WHERE organization_id=$1),
            'terms',(SELECT jsonb_agg(t ORDER BY message_id,term) FROM message_search_terms t WHERE organization_id=$1),
            'mentions',(SELECT jsonb_agg(m ORDER BY message_id,member_id) FROM message_mentions m WHERE organization_id=$1),
            'corrections',(SELECT jsonb_agg(c ORDER BY channel_id,scope_id,seq,sender) FROM message_count_corrections c WHERE organization_id=$1),
            'channel_reads',(SELECT jsonb_agg(p ORDER BY channel_id,member_id) FROM channel_read_positions p WHERE organization_id=$1),
            'topic_reads',(SELECT jsonb_agg(p ORDER BY topic_id,member_id) FROM topic_read_positions p WHERE organization_id=$1))"#)
        .bind(org).fetch_one(pool).await.unwrap()
}

async fn read(f: &Fixture, token: &str, path: &str) -> Value {
    let response = request(&f.app, "GET", path, token, Value::Null).await;
    let status = response.status();
    let payload = body(response).await;
    assert_eq!(status, StatusCode::OK, "{path}: {payload}");
    payload
}
