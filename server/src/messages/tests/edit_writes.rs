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
        let channel_id = Uuid::new_v4();
        channel(&pool, org, channel_id, actor, false).await;
        let state = AppState::for_test(pool.clone()).await;
        let app = enabled(state.clone());
        Self {
            pool,
            state,
            app,
            org,
            actor,
            token,
            channel: channel_id,
        }
    }

    async fn root(&self) -> Value {
        self.post(&self.token, self.channel, "oldneedle shared")
            .await
    }

    async fn post(&self, token: &str, channel: Uuid, text: &str) -> Value {
        sent(&self.app, token, channel, input(Uuid::new_v4(), text)).await
    }

    async fn member(&self) -> (Uuid, String) {
        let id = Uuid::new_v4();
        (id, member(&self.pool, self.org, id).await)
    }

    async fn private(&self) -> Uuid {
        let id = Uuid::new_v4();
        channel(&self.pool, self.org, id, self.actor, true).await;
        id
    }

    async fn edit(&self, target: &Value, op: &Value) -> Response {
        edit(
            &self.app,
            &self.token,
            self.channel,
            uuid(&target["id"]),
            op.clone(),
        )
        .await
    }

    async fn read(&self, token: &str, path: &str) -> Value {
        let response = request(&self.app, "GET", path, token, Value::Null).await;
        let status = response.status();
        let result = body(response).await;
        assert_eq!(status, StatusCode::OK, "{path}: {result}");
        result
    }

    async fn role(&self, actor: Uuid, role: &str) {
        sqlx::query("UPDATE users SET role=$3 WHERE organization_id=$1 AND id=$2")
            .bind(self.org)
            .bind(actor)
            .bind(role)
            .execute(&self.pool)
            .await
            .unwrap();
    }

    async fn grant(&self, channel: Uuid, actor: Uuid, manager: bool) {
        sqlx::query("INSERT INTO channel_members (organization_id,channel_id,member_id,manager) VALUES ($1,$2,$3,$4)")
            .bind(self.org).bind(channel).bind(actor).bind(manager).execute(&self.pool).await.unwrap();
    }

    async fn deactivate(&self, actor: Uuid, deactivated: bool) {
        sqlx::query("UPDATE users SET deactivated_at=CASE WHEN $3 THEN now() END WHERE organization_id=$1 AND id=$2")
            .bind(self.org).bind(actor).bind(deactivated).execute(&self.pool).await.unwrap();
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
        let status = response.status();
        let data = body(response).await;
        assert_eq!(status, StatusCode::CREATED, "{data}");
        uuid(&data["id"])
    }

    async fn snapshot(&self) -> Value {
        snapshot(&self.pool, self.org).await
    }

    async fn assert_quiet(&self, queue: &mut crate::messages::delivery::LiveQueue) {
        self.state.message_delivery.flush().await;
        assert!(queue.events.try_recv().is_err());
    }

    async fn queue(&self, channel: Uuid) -> crate::messages::delivery::LiveQueue {
        self.state.message_delivery.flush().await;
        let mut queue = self
            .state
            .message_delivery
            .queue(self.org, (self.actor, 0), 16);
        queue.subscribe(channel);
        queue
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

fn intent(message: &Value, text: &str) -> Value {
    json!({"operation_id":Uuid::new_v4(), "expected_version":message["version"], "body":text})
}

async fn edit(app: &Router, token: &str, channel: Uuid, message: Uuid, input: Value) -> Response {
    request(
        app,
        "POST",
        &format!("/api/v1/channels/{channel}/messages/{message}/edit"),
        token,
        input,
    )
    .await
}

async fn edited(response: Response) -> MessageMutationResponse {
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let status = response.status();
    let payload = body(response).await;
    assert_eq!(status, StatusCode::OK, "{payload}");
    let outcome: MessageMutationResponse = serde_json::from_value(payload).unwrap();
    assert!(!outcome.outcome_deleted);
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
    sqlx::query_scalar(
        "SELECT jsonb_build_object(
            'counter',(SELECT jsonb_agg(s ORDER BY channel_id) FROM channel_message_sequences s WHERE organization_id=$1),
            'messages',(SELECT jsonb_agg(m ORDER BY channel_id,seq) FROM messages m WHERE organization_id=$1),
            'topics',(SELECT jsonb_agg(t ORDER BY id) FROM topics t WHERE organization_id=$1),
            'log',(SELECT jsonb_agg(l ORDER BY channel_id,event_seq) FROM channel_log l WHERE organization_id=$1),
            'receipts',(SELECT jsonb_agg(r ORDER BY actor,operation_id) FROM operation_receipts r WHERE organization_id=$1),
            'terms',(SELECT jsonb_agg(t ORDER BY message_id,term) FROM message_search_terms t WHERE organization_id=$1),
            'mentions',(SELECT jsonb_agg(m ORDER BY message_id,member_id) FROM message_mentions m WHERE organization_id=$1),
            'counts',(SELECT jsonb_agg(c ORDER BY channel_id,scope_id,seq,sender) FROM message_count_corrections c WHERE organization_id=$1),
            'reactions',(SELECT jsonb_agg(r ORDER BY message_id,member_id,emoji) FROM message_reactions r WHERE organization_id=$1))",
    )
    .bind(org).fetch_one(pool).await.unwrap()
}

fn spawn_edit(
    app: &Router,
    token: &str,
    channel: Uuid,
    message: &Value,
    op: Value,
) -> tokio::task::JoinHandle<Response> {
    let (app, token, id) = (app.clone(), token.to_owned(), uuid(&message["id"]));
    tokio::spawn(async move { edit(&app, &token, channel, id, op).await })
}
