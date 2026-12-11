//! Persist a bounded set of main-timeline Sends in one Channel turn.

mod storage;
#[cfg(test)]
mod tests;
#[cfg(test)]
pub(in crate::messages) use tests::{AFTER_PROBE, BEFORE_FALLBACK};

use std::collections::HashSet;

use tokio::time::{Instant, timeout_at};
use uuid::Uuid;

use super::{admitted, preparation, receipt};
use crate::{
    AppState,
    channels::ChannelLock,
    database::InternalError,
    messages::{
        Message, MessageError, SendMessageRequest,
        admission::{SendPermit, SendWaiter, WORK_TIMEOUT},
        commit, fifo,
        search::extractor::Terms,
    },
};

type Scope = (Uuid, Uuid);
type Outcome = Result<Message, MessageError>;

pub(super) struct Send {
    pub sender: (Uuid, i64),
    pub input: SendMessageRequest,
}

struct Sidecar {
    terms: Terms,
    targets: Vec<Uuid>,
}

enum Ticket {
    Pending,
    Rejected(MessageError),
    Existing,
    Duplicate,
    Fresh(Vec<Uuid>),
}

enum Attempt {
    Done(Vec<Message>),
    Retry,
    Failed(MessageError),
}

pub(super) fn main_timeline(input: &SendMessageRequest) -> bool {
    input.topic_name.is_none() && input.reply_to.is_none()
}

pub(super) async fn persist(
    state: &AppState,
    sends: Vec<Send>,
    waiter: SendWaiter,
) -> Result<Vec<Outcome>, MessageError> {
    if !(1..=8).contains(&sends.len()) || sends.iter().any(|send| !main_timeline(&send.input)) {
        return Err(InternalError::Invariant.into());
    }
    let delivery = &state.message_delivery;
    let scope = waiter.key();
    let lane = waiter.enter_channel().await?;
    let inputs = sends
        .into_iter()
        .map(|send| (send.sender, send.input))
        .collect();
    let (mut permit, prepared) = delivery
        .send_preparation
        .prepare_group(lane, &delivery.work, inputs)
        .await?
        .admit()
        .await?;
    // Keep the logical turn while the original checkout and slots are released.
    let turn = permit.take_turn().ok_or(InternalError::Invariant)?;
    let (sends, sidecars): (Vec<_>, Vec<_>) = prepared
        .into_iter()
        .map(
            |(
                sender,
                preparation::PreparedSend {
                    input,
                    terms,
                    targets,
                },
            )| { (Send { sender, input }, Sidecar { terms, targets }) },
        )
        .unzip();

    let deadline = Instant::now() + WORK_TIMEOUT;
    let mut tickets: Vec<_> = sends.iter().map(|_| Ticket::Pending).collect();
    let attempt = match timeout_at(
        deadline,
        attempt(state, scope, &sends, sidecars, &mut tickets, permit),
    )
    .await
    {
        Ok(Ok(attempt)) => attempt,
        Ok(Err(error)) => Attempt::Failed(error),
        Err(_) => {
            tracing::warn!(target: "fukulow", event = "work_deadline_expired", operation = "send");
            Attempt::Failed(InternalError::Deadline.into())
        }
    };
    Ok(settle(state, scope, sends, tickets, deadline, attempt, turn).await)
}

async fn attempt(
    state: &AppState,
    scope @ (organization, channel): Scope,
    sends: &[Send],
    sidecars: Vec<Sidecar>,
    tickets: &mut [Ticket],
    permit: SendPermit,
) -> Result<Attempt, MessageError> {
    let mut tx = commit::Transaction::begin(
        permit,
        "BEGIN ISOLATION LEVEL READ COMMITTED",
        Some(organization),
    )
    .await?;
    let candidates: Vec<_> = sends
        .iter()
        .zip(&sidecars)
        .map(|(send, sidecar)| (send.sender, sidecar.targets.as_slice()))
        .collect();
    let Some(access) =
        ChannelLock::lock_send_set(tx.connection_mut()?, organization, channel, &candidates)
            .await?
    else {
        drop(sidecars);
        tx.rollback().await?;
        // The preflight hint only routes. A locked DM always uses its singleton path.
        return if sends.len() == 1 {
            Ok(Attempt::Retry)
        } else {
            Err(InternalError::Invariant.into())
        };
    };
    let mut authorized = Vec::new();
    for (index, access) in access.into_iter().enumerate() {
        match access.sender_visible {
            None => tickets[index] = Ticket::Rejected(MessageError::OrganizationUnavailable),
            Some(false) => tickets[index] = Ticket::Rejected(MessageError::NotFound),
            Some(true) => authorized.push((index, access)),
        }
    }
    if authorized.is_empty() {
        drop(sidecars);
        tx.rollback().await?;
        return Ok(Attempt::Done(Vec::new()));
    }

    #[cfg(test)]
    for (index, _) in &authorized {
        crate::messages::tests::removal::pause(sends[*index].input.client_message_id).await;
    }
    commit::lock(tx.connection_mut()?, organization, channel, false).await?;
    let keys: Vec<_> = authorized
        .iter()
        .map(|(index, _)| {
            let send = &sends[*index];
            (
                send.sender.0,
                send.input.client_message_id,
                send.input.history_generation,
            )
        })
        .collect();
    let probe = storage::probe(tx.connection_mut()?, organization, &keys).await?;
    if probe.len() != keys.len() {
        return Err(InternalError::Invariant.into());
    }
    let generation = probe[0].0;
    let mut seen = HashSet::new();
    let mut fresh = Vec::new();
    for (((index, access), (sender, client, _)), (_, exists)) in
        authorized.into_iter().zip(keys).zip(probe)
    {
        let input = &sends[index].input;
        tickets[index] = if input
            .history_generation
            .is_some_and(|supplied| supplied != generation)
        {
            Ticket::Rejected(MessageError::HistoryGenerationChanged)
        } else if exists {
            Ticket::Existing
        } else if access.archived {
            Ticket::Rejected(MessageError::ChannelArchived)
        } else if !seen.insert((sender, client)) {
            Ticket::Duplicate
        } else {
            fresh.push(index);
            Ticket::Fresh(access.accepted_targets)
        };
    }
    let Some(&first) = fresh.first() else {
        drop(sidecars);
        tx.rollback().await?;
        return Ok(Attempt::Done(Vec::new()));
    };
    let key = sends[first].input.client_message_id;
    #[cfg(test)]
    tests::AFTER_PROBE.pause(key).await;
    let written = write_set(
        &mut tx, scope, generation, sends, &sidecars, tickets, &fresh,
    )
    .await;
    drop(sidecars);
    let messages = match written {
        Ok(messages) => messages,
        Err(error) => {
            tx.rollback().await?;
            if let InternalError::Db(error) = error {
                crate::observability::database_failure(&error);
            }
            #[cfg(test)]
            tests::BEFORE_FALLBACK.pause(key).await;
            return Ok(Attempt::Retry);
        }
    };
    let delivery = &state.message_delivery;
    let first_seq = messages[0].created_seq;
    let notification = match delivery
        .commit_for_publication(tx, key, organization, channel, first_seq)
        .await
    {
        Ok(notification) => notification,
        Err(MessageError::Internal(error)) if commit::definitely_rolled_back(&error) => {
            #[cfg(test)]
            tests::BEFORE_FALLBACK.pause(key).await;
            return Ok(Attempt::Retry);
        }
        Err(error) => return Ok(Attempt::Failed(error)),
    };
    // The dispatcher passes exactly one Send. Keep Slice 1's per-Message handoff.
    let mut first = Some(notification);
    for message in &messages {
        delivery.channel_access.activity.message(
            state.pool.clone(),
            organization,
            channel,
            message.sender,
            message.created_seq,
        );
        first
            .take()
            .unwrap_or_else(|| delivery.notification(organization, channel, message.created_seq))
            .spawn(state.pool.clone(), message.clone());
    }
    Ok(Attempt::Done(messages))
}

async fn write_set(
    tx: &mut commit::Transaction,
    scope: Scope,
    generation: Uuid,
    sends: &[Send],
    sidecars: &[Sidecar],
    tickets: &[Ticket],
    fresh: &[usize],
) -> Result<Vec<Message>, InternalError> {
    let count = fresh.len() as i64;
    let last = storage::allocate(tx.connection_mut()?, scope, count).await?;
    let rows: Vec<_> = fresh
        .iter()
        .zip(last - count + 1..=last)
        .map(|(&index, seq)| {
            let Ticket::Fresh(targets) = &tickets[index] else {
                return Err(InternalError::Invariant);
            };
            let send = &sends[index];
            Ok(storage::Fresh {
                id: Uuid::new_v4(),
                seq,
                sender: send.sender.0,
                client: send.input.client_message_id,
                body: &send.input.body,
                terms: &sidecars[index].terms,
                targets,
            })
        })
        .collect::<Result<_, _>>()?;
    let mut messages =
        storage::insert_messages(tx.connection_mut()?, scope, generation, &rows).await?;
    if messages.len() != rows.len()
        || messages.iter().zip(&rows).any(|(message, row)| {
            (
                message.id,
                message.created_seq,
                message.sender,
                message.client_message_id,
                message.channel_id,
            ) != (row.id, row.seq, row.sender, row.client, scope.1)
        })
    {
        return Err(InternalError::Invariant);
    }
    storage::insert_search(tx.connection_mut()?, scope, &rows).await?;
    storage::insert_mentions(tx.connection_mut()?, scope, &rows).await?;
    storage::mention_names(tx.connection_mut()?, scope.0, &rows, &mut messages).await?;
    Ok(messages)
}

enum Settlement {
    Answered(Outcome),
    Canonical(Send),
}

async fn settle(
    state: &AppState,
    scope @ (organization, channel): Scope,
    sends: Vec<Send>,
    tickets: Vec<Ticket>,
    deadline: Instant,
    attempt: Attempt,
    turn: fifo::Ticket,
) -> Vec<Outcome> {
    let mut pending = Vec::with_capacity(sends.len());
    let (mut messages, mut failure, retry) = match attempt {
        Attempt::Done(messages) => (messages.into_iter(), None, false),
        Attempt::Retry => (Vec::new().into_iter(), None, true),
        Attempt::Failed(error) => (Vec::new().into_iter(), Some(error), false),
    };
    let failed = failure.is_some();
    let definite_failure = failure
        .as_ref()
        .filter(|error| !error.send_outcome_unknown())
        .map(MessageError::replay);
    let mut unknown_keys = HashSet::new();
    for (send, ticket) in sends.into_iter().zip(tickets) {
        let result = match (ticket, retry, failed) {
            (Ticket::Rejected(error), _, _) => Err(error),
            (Ticket::Existing, _, _) | (Ticket::Duplicate, false, false) => {
                pending.push(Settlement::Canonical(send));
                continue;
            }
            (_, true, _) => {
                let key = (send.sender.0, send.input.client_message_id);
                if unknown_keys.contains(&key) {
                    Err(MessageError::SendOutcomeUnknown)
                } else {
                    let result =
                        within_deadline(deadline, retry_singleton(state, scope, send, deadline))
                            .await;
                    if result
                        .as_ref()
                        .is_err_and(MessageError::send_outcome_unknown)
                    {
                        unknown_keys.insert(key);
                    }
                    result
                }
            }
            (_, _, true) => Err(failure
                .take()
                .or_else(|| definite_failure.as_ref().map(MessageError::replay))
                .unwrap_or(MessageError::SendOutcomeUnknown)),
            _ => messages
                .next()
                .ok_or_else(|| InternalError::Invariant.into()),
        };
        pending.push(Settlement::Answered(result));
    }
    // Canonical reads take their own authorization snapshot after persistence.
    drop(turn);
    let mut results = Vec::with_capacity(pending.len());
    for settled in pending {
        let result = match settled {
            Settlement::Answered(result) => result,
            Settlement::Canonical(send) => {
                within_deadline(deadline, async {
                    #[cfg(test)]
                    crate::messages::tests::send_preflight::after_rollback(
                        send.input.client_message_id,
                    )
                    .await;
                    receipt::committed(
                        &state.send_preflight_pool,
                        organization,
                        send.sender,
                        channel,
                        &send.input,
                    )
                    .await?
                    .ok_or_else(|| InternalError::Invariant.into())
                })
                .await
            }
        };
        results.push(result);
    }
    results
}

async fn within_deadline(deadline: Instant, future: impl Future<Output = Outcome>) -> Outcome {
    if Instant::now() >= deadline {
        return Err(InternalError::Deadline.into());
    }
    timeout_at(deadline, future)
        .await
        .map_err(|_| InternalError::Deadline)?
}

async fn retry_singleton(state: &AppState, scope: Scope, send: Send, deadline: Instant) -> Outcome {
    let delivery = &state.message_delivery;
    let (prepared, retained) = delivery
        .send_preparation
        .prepare_retry(&delivery.work, deadline, send.input)
        .await
        .map_err(|error| match error {
            MessageError::AdmissionRejected => InternalError::Deadline.into(),
            error => error,
        })?;
    let permit = delivery
        .admission()
        .retry_send_in_turn(scope, deadline)
        .await?;
    drop(retained);
    admitted::persist_admitted(state, scope.0, send.sender, scope.1, prepared, permit).await
}
