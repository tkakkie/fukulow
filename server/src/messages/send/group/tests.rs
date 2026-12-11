use std::time::Duration;

use axum::response::IntoResponse;
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use super::{Outcome, Scope, Send};
use crate::{
    AppState,
    messages::{
        SendMessageRequest,
        tests::{body, channel, member, organization},
    },
    test_support::Gates,
};

mod denials;
mod faults;
mod parity;
mod rls;

pub(in crate::messages) static AFTER_PROBE: Gates<Uuid> = Gates::new();
pub(in crate::messages) static BEFORE_FALLBACK: Gates<Uuid> = Gates::new();
const WAIT: Duration = Duration::from_secs(5);

struct Fixture {
    admin: PgPool,
    state: AppState,
    scope: Scope,
    sender: Uuid,
    peer: Uuid,
    token: String,
}

impl Fixture {
    async fn new(admin: PgPool) -> Self {
        let admin = crate::test_support::with_connection_budget(&admin, 20);
        let mut state = AppState::for_test(admin.clone()).await;
        state.message_delivery.enable_send_fifo();
        let org = organization(&admin).await;
        let sender = Uuid::new_v4();
        let peer = Uuid::new_v4();
        let token = member(&admin, org, sender).await;
        member(&admin, org, peer).await;
        let id = Uuid::new_v4();
        channel(&admin, org, id, sender, false).await;
        Self {
            admin,
            state,
            scope: (org, id),
            sender,
            peer,
            token,
        }
    }

    fn send(&self, text: &str) -> Send {
        make_send(self.sender, Uuid::new_v4(), text)
    }

    async fn run(&self, sends: Vec<Send>) -> Vec<Outcome> {
        run(&self.state, self.scope, sends).await
    }

    async fn grant(&self, id: Uuid, revision: i64) {
        sqlx::query("INSERT INTO channel_members (organization_id,channel_id,member_id,membership_revision) VALUES ($1,$2,$3,$4)")
            .bind(self.scope.0).bind(self.scope.1).bind(id).bind(revision).execute(&self.admin).await.unwrap();
    }

    async fn role(&self, id: Uuid, role: &str) {
        sqlx::query("UPDATE users SET role=$3 WHERE organization_id=$1 AND id=$2")
            .bind(self.scope.0)
            .bind(id)
            .bind(role)
            .execute(&self.admin)
            .await
            .unwrap();
    }

    async fn counts(&self) -> (i64, i64, i64, i64, i64) {
        sqlx::query_as(
            "SELECT
              COALESCE((SELECT seq FROM channel_message_sequences WHERE organization_id=$1 AND channel_id=$2),0),
              (SELECT count(*) FROM messages WHERE organization_id=$1 AND channel_id=$2),
              (SELECT count(*) FROM message_search_terms WHERE organization_id=$1 AND channel_id=$2),
              (SELECT count(*) FROM message_mentions WHERE organization_id=$1 AND channel_id=$2),
              COALESCE((SELECT appended FROM message_append_counts WHERE organization_id=$1 AND channel_id=$2 AND scope_id=$3 AND member_id=$3),0)",
        )
        .bind(self.scope.0).bind(self.scope.1).bind(Uuid::nil()).fetch_one(&self.admin).await.unwrap()
    }
}

fn make_send(sender: Uuid, client_message_id: Uuid, body: &str) -> Send {
    Send {
        sender: (sender, 0),
        input: SendMessageRequest {
            client_message_id,
            body: body.into(),
            topic_name: None,
            reply_to: None,
            history_generation: None,
        },
    }
}

async fn run(state: &AppState, scope: Scope, sends: Vec<Send>) -> Vec<Outcome> {
    let delivery = &state.message_delivery;
    let mut waiter = delivery.admission().reserve_send(scope.0, scope.1).unwrap();
    let _work = delivery.handoff_writer(&mut waiter);
    super::persist(state, sends, waiter).await.unwrap()
}

fn start(
    state: &AppState,
    scope: Scope,
    sends: Vec<Send>,
) -> tokio::task::JoinHandle<Vec<Outcome>> {
    let state = state.clone();
    tokio::spawn(async move { run(&state, scope, sends).await })
}

async fn denial(result: Outcome, status: u16, reason: &str) {
    let response = result.unwrap_err().into_response();
    assert_eq!(response.status(), status);
    assert_eq!(body(response).await, json!({"error": reason}));
}

async fn rows(admin: &PgPool, sql: &str, scope: Scope) -> Vec<Value> {
    sqlx::query(sql)
        .bind(scope.0)
        .bind(scope.1)
        .fetch_all(admin)
        .await
        .unwrap()
        .iter()
        .map(|row| row.get(0))
        .collect()
}

#[fukulow_test::test]
async fn group_repeated_keys_and_shared_client_id_follow_ticket_order(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let key = Uuid::new_v4();
    let text = format!("same bytes @{{member:{}}}", f.peer);
    let same = || make_send(f.sender, key, &text);
    let different = make_send(f.sender, key, "changed");
    let other = make_send(f.peer, key, "another sender");
    let mut stale = same();
    stale.input.history_generation = Some(Uuid::new_v4());
    let [stale, first, same, changed, other]: [_; 5] = f
        .run(vec![stale, same(), same(), different, other])
        .await
        .try_into()
        .unwrap();
    denial(stale, 409, "history_generation_changed").await;
    let first = first.unwrap();
    assert_eq!(first.created_seq, 1);
    assert_eq!(first.mentions.as_ref().unwrap()[0].member_id, f.peer);
    assert_eq!(same.unwrap().id, first.id);
    denial(
        changed,
        409,
        "client message id reused with different body, channel, Topic or reply target",
    )
    .await;
    let other = other.unwrap();
    assert_eq!((other.created_seq, other.sender), (2, f.peer));
    assert_ne!(first.id, other.id);
    assert_eq!(f.counts().await.4, 2);
}

#[fukulow_test::test]
async fn group_losing_key_race_rolls_back_peers_and_keeps_its_fifo_turn(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (org, _) = f.scope;
    let external_channel = Uuid::new_v4();
    channel(&f.admin, org, external_channel, f.sender, false).await;
    let first = f.send("first");
    let key = first.input.client_message_id;
    let after_probe = AFTER_PROBE.register(key);
    let before_fallback = BEFORE_FALLBACK.register(key);
    let loser = f.send("same key, other Channel");
    let winner_key = loser.input.client_message_id;
    let later = f.send("last in the group");
    let group = start(&f.state, f.scope, vec![first, loser, later]);
    after_probe.entered().await;

    let legacy = crate::app(
        AppState::for_test(f.admin.clone()).await,
        Default::default(),
    );
    let winner = crate::messages::tests::sent(
        &legacy,
        &f.token,
        external_channel,
        crate::messages::tests::input(winner_key, "same key, other Channel"),
    )
    .await;
    assert_eq!(winner["created_seq"], 1);
    let queued = start(&f.state, f.scope, vec![f.send("next FIFO turn")]);
    crate::test_support::eventually(WAIT, || f.state.message_delivery.fifo_depth() == 1).await;
    after_probe.release();

    before_fallback.entered().await;
    assert_eq!(f.counts().await, (0, 0, 0, 0, 0));
    assert!(!queued.is_finished());
    before_fallback.release();
    let [first, loser, last]: [_; 3] = group.await.unwrap().try_into().unwrap();
    assert_eq!(first.unwrap().created_seq, 1);
    denial(
        loser,
        409,
        "client message id reused with different body, channel, Topic or reply target",
    )
    .await;
    assert_eq!(last.unwrap().created_seq, 2);
    assert_eq!(queued.await.unwrap().pop().unwrap().unwrap().created_seq, 3);
    assert_eq!(f.counts().await.0, 3);
}
