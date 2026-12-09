mod fake;
mod replay;

use std::time::Duration;

use fukulow_api::{
    ChannelEventPage, ClientMessage, Message, MessagePage, MessageStateKind, ServerEvent,
};
use fukulow_client_core::{Availability, Input, PendingState};
use tokio::time::timeout;
use uuid::Uuid;

use self::fake::{Action, Fake, HttpStep};
use crate::{Identity, bot::Bot};

const A: Uuid = Uuid::from_u128(1);
const B: Uuid = Uuid::from_u128(2);
const MEMBER: Uuid = Uuid::from_u128(3);
const ORG: Uuid = Uuid::from_u128(4);
const GENERATION: Uuid = Uuid::from_u128(5);
const KEY: Uuid = Uuid::from_u128(6);

fn message(channel: Uuid, seq: i64) -> Message {
    Message {
        history_generation: GENERATION,
        id: Uuid::from_u128((channel.as_u128() << 64) | seq as u128),
        channel_id: channel,
        created_seq: seq,
        version: seq,
        deleted: false,
        client_message_id: KEY,
        sender: MEMBER,
        body: Some(format!("Message {seq}")),
        created_at: "2026-01-01T00:00:00Z".into(),
        edited_at: None,
        topic_id: None,
        reply_to: None,
        reply_root_id: None,
        mentions: None,
        reactions: None,
        my_reactions: None,
        reactions_version: None,
    }
}

fn history(channel: Uuid, cursor: i64, generation: Option<Uuid>) -> HttpStep {
    let filter = generation.map_or_else(String::new, |generation| {
        format!("&history_generation={generation}")
    });
    HttpStep::get(
        format!("/channels/{channel}/messages?limit=50{filter}"),
        MessagePage {
            as_of_seq: cursor,
            observed_seq: cursor,
            history_generation: GENERATION,
            messages: (cursor > 0)
                .then(|| message(channel, cursor))
                .into_iter()
                .collect(),
            has_more: false,
        },
    )
}

fn subscribe(channel_id: Uuid, after_seq: i64) -> Action {
    Action::Expect(ClientMessage::Subscribe {
        history_generation: Some(GENERATION),
        channel_id,
        after_seq,
    })
}

fn subscribed(channel_id: Uuid, caught_up_seq: i64) -> Action {
    Action::event(ServerEvent::Subscribed {
        channel_id,
        caught_up_seq,
        history_generation: GENERATION,
    })
}

fn event(channel: Uuid, seq: i64) -> ServerEvent {
    ServerEvent::Message {
        seq,
        kind: MessageStateKind::Create,
        message: message(channel, seq),
    }
}

async fn start(server: &Fake) -> Bot {
    let mut bot = Bot::new(
        &server.origin,
        ORG,
        &Identity {
            member: MEMBER,
            token: fake::TOKEN.into(),
        },
    )
    .unwrap();
    bot.start().await.unwrap();
    bot
}

async fn watch(bot: &mut Bot, channel: Uuid) {
    bot.apply(Input::Watch { channel }).await.unwrap();
}

async fn until(bot: &mut Bot, ready: impl Fn(&Bot) -> bool) {
    timeout(Duration::from_secs(4), async {
        while !ready(bot) {
            bot.advance(|_| true).await.unwrap();
        }
    })
    .await
    .expect("scripted server did not reach the expected core state");
}

fn position(bot: &Bot, channel: Uuid, cursor: i64) -> bool {
    bot.core().channel(channel).is_some_and(|view| {
        view.cursor == Some(cursor) && view.subscription.as_ref().is_some_and(|sub| sub.confirmed)
    })
}

fn positions(bot: &Bot, channel: Uuid) -> Vec<i64> {
    bot.core()
        .channel(channel)
        .unwrap()
        .messages
        .iter()
        .map(|m| m.created_seq)
        .collect()
}

#[tokio::test]
async fn reconnect_replays_from_each_channels_own_cursor() {
    let server = Fake::start(
        vec![history(A, 3, None), history(B, 7, Some(GENERATION))],
        vec![
            vec![
                subscribe(A, 3),
                subscribed(A, 3),
                Action::event(event(A, 4)),
                subscribe(B, 7),
                subscribed(B, 7),
                Action::Disconnect,
            ],
            vec![
                subscribe(A, 4),
                Action::event(event(A, 5)),
                subscribed(A, 5),
                subscribe(B, 7),
                Action::event(event(B, 8)),
                subscribed(B, 8),
            ],
        ],
    )
    .await;
    let mut bot = start(&server).await;
    watch(&mut bot, A).await;
    until(&mut bot, |bot| position(bot, A, 4)).await;
    let first = bot.core().session().connection;
    watch(&mut bot, B).await;
    until(&mut bot, |bot| position(bot, A, 5) && position(bot, B, 8)).await;
    assert_ne!(first, bot.core().session().connection);
    assert_eq!(positions(&bot, A), [3, 4, 5]);
    assert_eq!(positions(&bot, B), [7, 8]);
    drop(bot);
    server.verify().await;
}

#[tokio::test]
async fn ambiguous_send_resends_the_same_intent_and_settles_canonical_message() {
    let canonical = message(A, 1);
    let server = Fake::start(
        vec![
            history(A, 0, None),
            HttpStep::post_drop(A),
            HttpStep::post_receipt(A, canonical.clone()),
        ],
        vec![vec![subscribe(A, 0), subscribed(A, 0)]],
    )
    .await;
    let mut bot = start(&server).await;
    watch(&mut bot, A).await;
    until(&mut bot, |bot| position(bot, A, 0)).await;
    bot.apply(Input::UserSend {
        channel: A,
        client_message_id: KEY,
        body: canonical.body.clone().unwrap(),
        reply_to: None,
        topic_name: Some("Replay".into()),
        reply_root_id: None,
    })
    .await
    .unwrap();
    until(&mut bot, |bot| {
        bot.core()
            .channel(A)
            .unwrap()
            .pending
            .first()
            .is_some_and(|p| p.state == PendingState::Unknown)
    })
    .await;
    bot.apply(Input::UserRetry {
        channel: A,
        client_message_id: KEY,
    })
    .await
    .unwrap();
    until(&mut bot, |bot| !bot.core().has_pending()).await;
    let view = bot.core().channel(A).unwrap();
    assert_eq!(view.messages.len(), 1);
    assert_eq!(view.messages[0].id, canonical.id);
    assert_eq!(view.cursor, Some(0), "an ACK alone is not stream coverage");
    drop(bot);
    let sends = server.verify().await;
    assert_eq!(sends.len(), 2);
    assert_eq!(sends[0], sends[1]);
    assert_eq!(sends[0]["client_message_id"], KEY.to_string());
    assert_eq!(sends[0]["topic_name"], "Replay");
}

#[tokio::test]
async fn refused_private_channel_stays_unavailable_after_reconnect() {
    let server = Fake::start(
        vec![history(A, 3, None), history(B, 7, Some(GENERATION))],
        vec![
            vec![
                subscribe(A, 3),
                subscribed(A, 3),
                subscribe(B, 7),
                Action::event(ServerEvent::Error {
                    channel_id: Some(B),
                    code: "channel_not_found".into(),
                }),
                Action::Expect(ClientMessage::Unsubscribe { channel_id: B }),
                Action::Disconnect,
            ],
            vec![
                subscribe(A, 3),
                Action::event(event(A, 4)),
                subscribed(A, 4),
            ],
        ],
    )
    .await;
    let mut bot = start(&server).await;
    watch(&mut bot, A).await;
    until(&mut bot, |bot| position(bot, A, 3)).await;
    watch(&mut bot, B).await;
    until(&mut bot, |bot| {
        bot.core().channel(B).unwrap().state == Availability::Unavailable
    })
    .await;
    assert!(bot.core().session().connected);
    until(&mut bot, |bot| position(bot, A, 4)).await;
    let denied = bot.core().channel(B).unwrap();
    assert_eq!(denied.state, Availability::Unavailable);
    assert_eq!(denied.cursor, Some(7));
    assert!(denied.subscription.is_none());
    drop(bot);
    server.verify().await;
}

#[tokio::test]
async fn missing_replay_range_is_filled_without_duplicate_or_lost_messages() {
    let server = Fake::start(
        vec![
            history(A, 2, None),
            HttpStep::get(
                format!(
                    "/channels/{A}/events?limit=50&after_seq=2&history_generation={GENERATION}"
                ),
                ChannelEventPage {
                    history_generation: GENERATION,
                    events: (3..=5).map(|seq| event(A, seq)).collect(),
                    has_more: false,
                },
            ),
        ],
        vec![vec![
            subscribe(A, 2),
            Action::event(event(A, 5)),
            Action::event(event(A, 5)),
            subscribed(A, 5),
        ]],
    )
    .await;
    let mut bot = start(&server).await;
    watch(&mut bot, A).await;
    until(&mut bot, |bot| {
        bot.core().channel(A).unwrap().fill.is_some()
    })
    .await;
    assert_eq!(bot.core().channel(A).unwrap().cursor, Some(2));
    until(&mut bot, |bot| position(bot, A, 5)).await;
    assert_eq!(positions(&bot, A), [2, 3, 4, 5]);
    assert!(bot.core().channel(A).unwrap().fill.is_none());
    drop(bot);
    server.verify().await;
}

#[test]
fn only_the_active_job_and_session_match_the_launcher_marker() {
    let line = "/fixture/queue.json: first, replay 2026-01-01T00:00:00.000Z session active\n";
    assert!(crate::matches_claim(line, "replay", "active"));
    assert!(!crate::matches_claim(line, "play", "active"));
    assert!(!crate::matches_claim(line, "replay", "stale"));
}
