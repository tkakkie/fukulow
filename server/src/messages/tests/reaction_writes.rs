use super::*;
use std::time::Duration;

use crate::messages::reactions::handlers::ReactionResponse;

mod concurrency;
mod denials;
mod locked_access;

struct Fixture {
    pool: PgPool,
    app: Router,
    state: AppState,
    org: Uuid,
    channel: Uuid,
    actor: Uuid,
    token: String,
    message: Uuid,
}

impl Fixture {
    async fn new(pool: PgPool) -> Self {
        let org = organization(&pool).await;
        let actor = Uuid::new_v4();
        let token = member(&pool, org, actor).await;
        let public = Uuid::new_v4();
        channel(&pool, org, public, actor, false).await;
        let state = AppState::for_test(pool.clone()).await;
        let app = enabled_app(state.clone());
        let message = create(&app, &token, public).await;
        Self {
            pool,
            app,
            state,
            org,
            channel: public,
            actor,
            token,
            message,
        }
    }

    async fn react(&self, intent: &Value) -> Response {
        react(&self.app, &self.token, self.channel, self.message, intent).await
    }

    async fn snapshot(&self) -> Value {
        snapshot(&self.pool, self.org, self.channel).await
    }

    async fn new_member(&self) -> (Uuid, String) {
        let id = Uuid::new_v4();
        (id, member(&self.pool, self.org, id).await)
    }

    async fn tombstone(&self) {
        sqlx::query("UPDATE messages SET deleted=true WHERE organization_id=$1 AND id=$2")
            .bind(self.org)
            .bind(self.message)
            .execute(&self.pool)
            .await
            .unwrap();
    }

    async fn grant(&self, channel: Uuid, member: Uuid) {
        sqlx::query(
            "INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)",
        )
        .bind(self.org)
        .bind(channel)
        .bind(member)
        .execute(&self.pool)
        .await
        .unwrap();
    }
}

fn enabled_app(state: AppState) -> Router {
    crate::app(
        state,
        crate::ServeOptions {
            reaction_writes: true,
            ..Default::default()
        },
    )
}

async fn create(app: &Router, token: &str, channel: Uuid) -> Uuid {
    let root = sent(app, token, channel, input(Uuid::new_v4(), "root")).await;
    serde_json::from_value(root["id"].clone()).unwrap()
}

async fn react(
    app: &Router,
    token: &str,
    channel: Uuid,
    message: Uuid,
    intent: &Value,
) -> Response {
    request(
        app,
        "POST",
        &format!("/api/v1/channels/{channel}/messages/{message}/reactions"),
        token,
        intent.clone(),
    )
    .await
}

fn intent(actor: Uuid, emoji: &str, present: bool) -> Value {
    json!({
        "operation_id": Uuid::new_v4(),
        "member_id": actor,
        "emoji": emoji,
        "present": present
    })
}

fn key(intent: &Value) -> Uuid {
    serde_json::from_value(intent["operation_id"].clone()).unwrap()
}

async fn accepted(response: Response) -> ReactionResponse {
    let status = response.status();
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let payload = body(response).await;
    assert_eq!(status, StatusCode::OK, "{payload}");
    serde_json::from_value(payload).unwrap()
}

pub(super) async fn error(response: Response, status: StatusCode, code: &str) {
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(response.status(), status);
    assert_eq!(body(response).await, json!({"error": code}));
}

pub(super) async fn snapshot(pool: &PgPool, org: Uuid, channel: Uuid) -> Value {
    sqlx::query_scalar(
        r#"WITH target AS (SELECT id, version, reactions_version FROM messages WHERE organization_id=$1 AND channel_id=$2)
           SELECT jsonb_build_object(
             'counter', (SELECT to_jsonb(s) FROM channel_message_sequences s WHERE organization_id=$1 AND channel_id=$2),
             'messages', (SELECT jsonb_agg(t ORDER BY id) FROM target t),
             'log', (SELECT jsonb_agg(l ORDER BY event_seq) FROM channel_log l WHERE organization_id=$1 AND channel_id=$2),
             'receipts', (SELECT jsonb_agg(r ORDER BY operation_id) FROM operation_receipts r WHERE organization_id=$1 AND channel_id=$2),
             'reactions', (SELECT jsonb_agg(r ORDER BY message_id,member_id,emoji) FROM message_reactions r WHERE organization_id=$1 AND message_id IN (SELECT id FROM target)),
             'counts', (SELECT jsonb_agg(c ORDER BY message_id,emoji) FROM message_reaction_counts c WHERE organization_id=$1 AND message_id IN (SELECT id FROM target)))"#,
    )
    .bind(org)
    .bind(channel)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn reaction_writes_default_off_before_any_database_access() {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(100))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .unwrap();
    let app = crate::app(AppState::with_test_pool(pool), Default::default());
    let org = Uuid::new_v4();
    for (org, token) in [
        (org.to_string(), "d".repeat(64)),
        ("invalid".into(), String::new()),
    ] {
        let response = request(
            &app,
            "POST",
            &format!(
                "/api/v1/orgs/{org}/channels/{}/messages/{}/reactions",
                Uuid::new_v4(),
                Uuid::new_v4()
            ),
            &token,
            json!({}),
        )
        .await;
        assert!(response.headers().get(header::RETRY_AFTER).is_none());
        error(
            response,
            StatusCode::SERVICE_UNAVAILABLE,
            "reaction_writes_disabled",
        )
        .await;
    }
}

#[fukulow_test::test]
async fn reaction_set_receipts_keep_original_outcomes_and_never_revive_state(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let add = intent(f.actor, "👍", true);
    let remove = intent(f.actor, "👍", false);
    let absent = accepted(f.react(&remove).await).await;
    assert_eq!(
        (
            absent.operation_event_seq,
            absent.reactions_version,
            absent.observed_seq
        ),
        (None, 0, 1)
    );
    assert_eq!(f.snapshot().await["receipts"][0]["outcome_present"], false);
    let added = accepted(f.react(&add).await).await;
    assert_eq!(
        (
            added.operation_event_seq,
            added.reactions_version,
            added.observed_seq
        ),
        (Some(2), 2, 2)
    );
    assert_eq!(added.my_reactions, ["👍"]);
    assert_eq!(added.reactions[0].count, 1);

    let snap = f.snapshot().await;
    assert_eq!(snap["counter"]["mutation_seq"], 0);
    assert_eq!(snap["messages"][0]["version"], 1);
    assert_eq!(snap["counts"][0]["count"], 1);
    assert_eq!(snap["reactions"].as_array().unwrap().len(), 1);
    assert_eq!(
        accepted(f.react(&add).await).await.operation_event_seq,
        Some(2)
    );
    for (field, value) in [("emoji", json!("😮")), ("present", json!(false))] {
        let mut changed = add.clone();
        changed[field] = value;
        error(
            f.react(&changed).await,
            StatusCode::CONFLICT,
            "operation_conflict",
        )
        .await;
    }
    assert_eq!(f.snapshot().await, snap);

    let no_op = intent(f.actor, "👍", true);
    assert_eq!(
        accepted(f.react(&no_op).await).await.operation_event_seq,
        None
    );
    let mut after_no_op = f.snapshot().await;
    let receipts = after_no_op
        .as_object_mut()
        .unwrap()
        .remove("receipts")
        .unwrap();
    assert!(
        receipts
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["operation_id"] == no_op["operation_id"]
                && r["outcome_present"] == true
                && r["outcome_event_seq"].is_null())
    );
    let mut original = snap;
    original.as_object_mut().unwrap().remove("receipts");
    assert_eq!(after_no_op, original);

    let removed = accepted(f.react(&intent(f.actor, "👍", false)).await).await;
    assert_eq!(removed.operation_event_seq, Some(3));
    let after = f.snapshot().await;
    assert!(after["counts"].is_null());
    assert!(after["reactions"].is_null());
    for (retry, original_seq) in [(&add, Some(2)), (&no_op, None)] {
        let outcome = accepted(f.react(retry).await).await;
        assert!(outcome.present);
        assert_eq!(outcome.operation_event_seq, original_seq);
        assert_eq!((outcome.reactions_version, outcome.observed_seq), (3, 3));
        assert!(outcome.reactions.is_empty());
        assert!(outcome.my_reactions.is_empty());
    }
    assert_eq!(f.snapshot().await, after);
    f.tombstone().await;
    let outcome = accepted(f.react(&add).await).await;
    assert!(outcome.deleted && outcome.present && outcome.reactions.is_empty());
    assert_eq!(outcome.operation_event_seq, Some(2));
}

#[fukulow_test::test]
async fn reaction_receipts_expire_from_created_at_and_replace_outcome_present(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let add = intent(f.actor, "👍", true);
    assert_eq!(
        accepted(f.react(&add).await).await.operation_event_seq,
        Some(2)
    );
    let mut remove = add.clone();
    remove["present"] = json!(false);
    let age = |age: &'static str| {
        sqlx::query("UPDATE operation_receipts SET created_at=now()-$3::interval WHERE organization_id=$1 AND operation_id=$2")
            .bind(f.org).bind(key(&add)).bind(age).execute(&f.pool)
    };
    age("6 days 23 hours 59 minutes").await.unwrap();
    error(
        f.react(&remove).await,
        StatusCode::CONFLICT,
        "operation_conflict",
    )
    .await;
    age("7 days").await.unwrap();
    let replaced = accepted(f.react(&remove).await).await;
    assert_eq!(replaced.operation_event_seq, Some(3));
    assert!(!replaced.present);
    let state = f.snapshot().await;
    assert_eq!(state["receipts"].as_array().unwrap().len(), 1);
    assert_eq!(state["receipts"][0]["outcome_present"], false);
    assert_eq!(
        accepted(f.react(&remove).await).await.operation_event_seq,
        Some(3)
    );
    error(
        f.react(&add).await,
        StatusCode::CONFLICT,
        "operation_conflict",
    )
    .await;
}
