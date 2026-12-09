use crate::{Identity, Result, bot::Bot};
use fukulow_api::Message;
use fukulow_client_core::Input;
use futures_util::{StreamExt, stream};
use hyper::Uri;
use serde::{Deserialize, Serialize};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::time::{Instant, sleep_until, timeout};
use uuid::Uuid;

#[derive(Deserialize)]
pub(crate) struct Fixture {
    organization: Uuid,
    generation: Uuid,
    lanes: Vec<Lane>,
}

#[derive(Deserialize)]
struct Lane {
    identity: Identity,
    slots: Vec<Slot>,
}

#[derive(Deserialize)]
struct Slot {
    index: usize,
    at_ms: u64,
    end_ms: u64,
    channel: Uuid,
    client: Uuid,
    body: String,
}

#[derive(Serialize)]
struct Receipt {
    index: usize,
    started_ms: u128,
    ended_ms: u128,
    ms: f64,
    on_schedule: bool,
    message: Option<MessageIdentity>,
}

#[derive(Serialize)]
struct MessageIdentity {
    id: Uuid,
    channel: Uuid,
    client: Uuid,
    sender: Uuid,
    seq: i64,
    mentions: Vec<Uuid>,
}

fn wall_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

async fn open(origin: &Uri, org: Uuid, generation: Uuid, identity: &Identity) -> Result<Bot> {
    let mut bot = Bot::new(origin, org, identity)?;
    bot.start().await?;
    if !bot.core().session().connected {
        return Err("writer WebSocket could not connect".into());
    }
    bot.apply(Input::HistoryGeneration {
        generation: Some(generation),
    })
    .await?;
    Ok(bot)
}

async fn send(bot: &mut Bot, slot: &Slot) -> Result<Option<Message>> {
    bot.apply(Input::UserSend {
        channel: slot.channel,
        client_message_id: slot.client,
        body: slot.body.clone(),
        reply_to: None,
        topic_name: None,
        reply_root_id: None,
    })
    .await?;
    let mut message = None;
    let mut finished = false;
    while !finished {
        bot.advance_observed(
            |_| true,
            |input| match input {
                Input::Ack { message: ack, .. } if ack.client_message_id == slot.client => {
                    message = Some(ack.clone());
                    finished = true;
                }
                Input::SendFailed { .. } => finished = true,
                _ => {}
            },
        )
        .await?;
    }
    Ok(message)
}

async fn lane(mut bot: Bot, slots: Vec<Slot>, start: Instant, wall_start: u128) -> Result<()> {
    for slot in slots {
        let target = start + Duration::from_millis(slot.at_ms);
        while Instant::now() < target {
            tokio::select! {
                () = sleep_until(target) => break,
                result = bot.advance(|_| true) => result?,
            }
        }
        let before = Instant::now();
        let started_ms = wall_ms();
        let result = timeout(crate::REQUEST_TIMEOUT, send(&mut bot, &slot)).await;
        let ended_ms = wall_ms();
        let on_schedule =
            started_ms >= wall_start && started_ms < wall_start + u128::from(slot.end_ms);
        let message = result
            .ok()
            .and_then(std::result::Result::ok)
            .flatten()
            .map(|value| MessageIdentity {
                id: value.id,
                channel: value.channel_id,
                sender: value.sender,
                client: value.client_message_id,
                seq: value.created_seq,
                mentions: value
                    .mentions
                    .unwrap_or_default()
                    .into_iter()
                    .map(|mention| mention.member_id)
                    .collect(),
            });
        println!(
            "SEND {}",
            serde_json::to_string(&Receipt {
                index: slot.index,
                started_ms,
                ended_ms,
                ms: before.elapsed().as_secs_f64() * 1000.0,
                on_schedule,
                message,
            })?
        );
    }
    Ok(())
}

pub(crate) async fn run(origin: &Uri, fixture: Fixture) -> Result<()> {
    let mut bots = Vec::new();
    let mut opening = stream::iter(fixture.lanes.into_iter().map(|lane| async move {
        let bot = open(
            origin,
            fixture.organization,
            fixture.generation,
            &lane.identity,
        )
        .await?;
        Ok::<_, Box<dyn std::error::Error>>((bot, lane.slots))
    }))
    .buffer_unordered(32);
    while let Some(bot) = opening.next().await {
        bots.push(bot?);
    }
    println!("READY");
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    let wall_start: u128 = line.trim().parse()?;
    let delta = u64::try_from(
        wall_start
            .checked_sub(wall_ms())
            .ok_or("start time already passed")?,
    )?;
    let start = Instant::now() + Duration::from_millis(delta);
    let mut running = stream::iter(
        bots.into_iter()
            .map(|(bot, slots)| lane(bot, slots, start, wall_start)),
    )
    .buffer_unordered(512);
    while let Some(result) = running.next().await {
        result?;
    }
    Ok(())
}
