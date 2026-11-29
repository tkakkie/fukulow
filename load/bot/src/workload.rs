//! Report-only replay and recovery workload on isolated fixture Channels.
use std::{collections::BTreeSet, time::Duration};

use fukulow_api::{Message, MessageStateKind, ServerEvent};
use fukulow_client_core::{Availability, Input, PendingState};
use hyper::Uri;
use serde::{Deserialize, Serialize};
use tokio::time::{Instant, timeout};
use uuid::Uuid;

use crate::{Identity, Result, bot::Bot};

pub const GAP: i64 = 50;
pub const CASE_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Fixture {
    pub organization: Uuid,
    pub channel: Uuid,
    pub reader: Identity,
    pub writer: Identity,
}

#[derive(Serialize)]
pub struct Replay {
    from_seq: i64,
    through_seq: i64,
    withheld_seq: i64,
    websocket_messages: usize,
    replay_ms: u128,
    recovered_ms: u128,
}

pub async fn replay(origin: &Uri, fixture: Fixture) -> Result<Replay> {
    timeout(CASE_TIMEOUT, run(origin, fixture))
        .await
        .map_err(|_| "case timed out")?
}

async fn run(origin: &Uri, fixture: Fixture) -> Result<Replay> {
    let Fixture {
        organization,
        channel,
        reader,
        writer,
    } = fixture;
    let mut writer = Bot::new(origin, organization, &writer)?;
    let mut reader = Bot::new(origin, organization, &reader)?;
    watch(&mut writer, channel).await?;
    let from_seq = watch(&mut reader, channel).await?;
    let through_seq = from_seq
        .checked_add(GAP)
        .ok_or("Channel sequence overflow")?;
    let generation = reader
        .core()
        .session()
        .history_generation
        .ok_or("missing history generation")?;
    reader.disconnect().await?;

    let mut expected = Vec::new();
    for seq in (from_seq + 1)..=through_seq {
        let message = write(&mut writer, channel).await?;
        if message.created_seq != seq
            || message.version != seq
            || message.history_generation != generation
        {
            return Err("fixture Channel changed outside the workload".into());
        }
        expected.push(message);
    }

    let start = Instant::now();
    let mut replay_ms = None;
    let mut positions = BTreeSet::new();
    let withheld_seq = from_seq + GAP / 2;
    let mut observed_fill = false;
    loop {
        reader
            .advance(|event| {
                match event {
                    ServerEvent::Message {
                        seq,
                        kind: MessageStateKind::Create,
                        message,
                    } if message.channel_id == channel
                        && message.history_generation == generation =>
                    {
                        positions.insert(*seq);
                        // Withhold all copies so only the core's HTTP fill can close this gap.
                        return *seq != withheld_seq;
                    }
                    ServerEvent::Subscribed {
                        channel_id,
                        caught_up_seq,
                        history_generation,
                    } if *channel_id == channel
                        && *caught_up_seq == through_seq
                        && *history_generation == generation =>
                    {
                        replay_ms.get_or_insert(start.elapsed().as_millis());
                    }
                    _ => {}
                }
                true
            })
            .await?;
        check_available(&reader, channel)?;
        let view = reader
            .core()
            .channel(channel)
            .ok_or("missing reader Channel")?;
        observed_fill |= view.fill.is_some();
        if view
            .subscription
            .as_ref()
            .is_some_and(|sub| sub.after != from_seq || sub.watermark > through_seq)
            || view.cursor.is_some_and(|cursor| cursor > through_seq)
            || reader.core().session().history_generation != Some(generation)
        {
            return Err("unexpected Channel cursor or history generation".into());
        }
        if let Some(replay_ms) = replay_ms
            && view.cursor == Some(through_seq)
            && view.subscription.as_ref().is_some_and(|sub| sub.confirmed)
        {
            if !observed_fill || positions.iter().copied().ne((from_seq + 1)..=through_seq) {
                return Err("replay or gap fill did not cover the expected range".into());
            }
            let recovered = view
                .messages
                .iter()
                .filter(|message| message.created_seq > from_seq);
            if !recovered
                .map(|message| {
                    (
                        message.id,
                        message.created_seq,
                        message.version,
                        &message.body,
                    )
                })
                .eq(expected.iter().map(|message| {
                    (
                        message.id,
                        message.created_seq,
                        message.version,
                        &message.body,
                    )
                }))
            {
                return Err("recovered Messages differ from committed Messages".into());
            }
            return Ok(Replay {
                from_seq,
                through_seq,
                withheld_seq,
                websocket_messages: positions.len(),
                replay_ms,
                recovered_ms: start.elapsed().as_millis(),
            });
        }
    }
}

async fn watch(bot: &mut Bot, channel: Uuid) -> Result<i64> {
    bot.start().await?;
    bot.apply(Input::Watch { channel }).await?;
    loop {
        check_available(bot, channel)?;
        if let Some(view) = bot.core().channel(channel)
            && let Some(cursor) = view.cursor
            && view
                .subscription
                .as_ref()
                .is_some_and(|sub| sub.confirmed && sub.watermark <= cursor)
        {
            return Ok(cursor);
        }
        bot.advance(|_| true).await?;
    }
}

async fn write(bot: &mut Bot, channel: Uuid) -> Result<Message> {
    let client_message_id = Uuid::new_v4();
    bot.apply(Input::UserSend {
        channel,
        client_message_id,
        body: format!("Native load bot {client_message_id}"),
        topic_name: None,
        reply_to: None,
        reply_root_id: None,
    })
    .await?;
    loop {
        check_available(bot, channel)?;
        let view = bot
            .core()
            .channel(channel)
            .ok_or("missing writer Channel")?;
        if let Some(message) = view.messages.iter().find(|message| {
            message.client_message_id == client_message_id
                && message.sender == bot.core().session().self_id
        }) {
            return Ok((**message).clone());
        }
        if view.pending.iter().any(|pending| {
            pending.client_message_id == client_message_id
                && matches!(pending.state, PendingState::Unknown | PendingState::Failed)
        }) {
            return Err("fixture writer could not confirm its send".into());
        }
        bot.advance(|_| true).await?;
    }
}

fn check_available(bot: &Bot, channel: Uuid) -> Result<()> {
    if !bot.core().session().running {
        return Err("Organization unavailable".into());
    }
    if let Some(view) = bot.core().channel(channel) {
        if view.state == Availability::Unavailable {
            return Err("Channel unavailable".into());
        }
        if view.cursor.is_none() && view.history_error {
            return Err("Channel bootstrap failed".into());
        }
    }
    Ok(())
}
