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
        admission::{SendPermit, WORK_TIMEOUT},
        commit, fifo,
        search::extractor::Terms,
    },
};

type Scope = (Uuid, Uuid);
pub(super) type Outcome = Result<Message, MessageError>;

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

#[cfg(test)]
async fn persist(
    state: &AppState,
    sends: Vec<Send>,
    waiter: crate::messages::admission::SendWaiter,
) -> Result<Vec<Outcome>, MessageError> {
    if !(1..=fifo::GROUP_CAP).contains(&sends.len())
        || sends.iter().any(|send| !main_timeline(&send.input))
    {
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
    let mut outcomes = std::iter::repeat_with(|| Err(InternalError::Invariant.into()))
        .take(prepared.len())
        .collect::<Vec<_>>();
    persist_prepared(state, scope, prepared, permit, turn, |index, outcome| {
        outcomes[index] = outcome;
    })
    .await;
    Ok(outcomes)
}

pub(super) async fn persist_prepared(
    state: &AppState,
    scope: Scope,
    prepared: Vec<((Uuid, i64), preparation::PreparedSend)>,
    permit: SendPermit,
    turn: fifo::Ticket,
    respond: impl FnMut(usize, Outcome),
) {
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
    let fresh = match &attempt {
        Attempt::Done(messages) => messages.len(),
        _ => 0,
    };
    turn.record_group(fresh);
    settle(
        state,
        scope,
        sends.into_iter().zip(tickets),
        deadline,
        attempt,
        turn,
        respond,
    )
    .await;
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
        return Ok(Attempt::Retry);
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
    let notification = match delivery
        .commit_for_publication(tx, key, organization, channel, messages[0].created_seq)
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
    for message in &messages {
        delivery.channel_access.activity.message(
            state.pool.clone(),
            organization,
            channel,
            message.sender,
            message.created_seq,
        );
    }
    notification.spawn_range(
        state.pool.clone(),
        messages.iter().cloned().map(Into::into).collect(),
    );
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

async fn settle(
    state: &AppState,
    scope: Scope,
    sends: impl Iterator<Item = (Send, Ticket)>,
    deadline: Instant,
    attempt: Attempt,
    turn: fifo::Ticket,
    mut respond: impl FnMut(usize, Outcome),
) {
    let mut canonical = Vec::new();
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
    for (index, (send, ticket)) in sends.enumerate() {
        let result = match (ticket, retry, failed) {
            (Ticket::Rejected(error), _, _) => Err(error),
            (Ticket::Existing, _, _) | (Ticket::Duplicate, false, false) => {
                canonical.push((index, send));
                continue;
            }
            (_, true, _) => {
                let key = (send.sender.0, send.input.client_message_id);
                if unknown_keys.contains(&key) {
                    Err(MessageError::SendOutcomeUnknown)
                } else {
                    let result = within_deadline(
                        deadline,
                        retry_singleton(state, scope, send, deadline, &turn),
                    )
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
        respond(index, result);
    }
    // Canonical reads take their own authorization snapshot after persistence.
    drop(turn);
    let mut reads = tokio::task::JoinSet::new();
    for (index, send) in canonical {
        let state = state.clone();
        let read = async move {
            let result = within_deadline(deadline, resolve(&state, scope, send)).await;
            (index, result)
        };
        #[cfg(test)]
        let read = crate::database::test_inherit_acquisitions(read);
        reads.spawn(read);
    }
    while let Some(result) = reads.join_next().await {
        match result {
            Ok((index, result)) => respond(index, result),
            Err(error) => crate::report_internal_failure(&InternalError::from(error)),
        }
    }
}

async fn resolve(state: &AppState, (organization, channel): Scope, send: Send) -> Outcome {
    #[cfg(test)]
    crate::messages::tests::send_preflight::after_rollback(send.input.client_message_id).await;
    receipt::committed(
        &state.send_preflight_pool,
        organization,
        send.sender,
        channel,
        &send.input,
    )
    .await?
    .ok_or_else(|| InternalError::Invariant.into())
}

async fn within_deadline(deadline: Instant, future: impl Future<Output = Outcome>) -> Outcome {
    if Instant::now() >= deadline {
        return Err(InternalError::Deadline.into());
    }
    timeout_at(deadline, future)
        .await
        .map_err(|_| InternalError::Deadline)?
}

async fn retry_singleton(
    state: &AppState,
    scope: Scope,
    send: Send,
    deadline: Instant,
    turn: &fifo::Ticket,
) -> Outcome {
    let delivery = &state.message_delivery;
    let idle = turn.idle();
    let (prepared, retained) = delivery
        .send_preparation
        .prepare_retry(&delivery.work, deadline, send.input)
        .await
        .map_err(|error| match error {
            MessageError::AdmissionRejected => InternalError::Deadline.into(),
            error => error,
        })?;
    drop(idle);
    let permit = delivery
        .admission()
        .retry_send_in_turn(scope, deadline, turn)
        .await?;
    drop(retained);
    admitted::persist_admitted_with(
        state,
        Some(turn),
        scope.0,
        send.sender,
        scope.1,
        prepared,
        permit,
    )
    .await
}
