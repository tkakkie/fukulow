use fukulow_api::{MessageEventType, MessageReactionEvent, ReactionCount, ReactionEventKind};
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use uuid::Uuid;

use super::{
    ReactionEmojiSet,
    handlers::{ReactionRequest, ReactionResponse},
    storage::{self, Snapshot},
};
use crate::{
    AppState, channels,
    database::{self, InternalError},
    messages::{
        ChannelEvent, MessageError, admission, commit, error::dm_error, limiter, log, receipts,
    },
};

const MAX_DISTINCT_EMOJI: usize = 20;

pub(super) struct Reaction {
    pub(super) organization: Uuid,
    pub(super) member: (Uuid, i64),
    pub(super) channel: Uuid,
    pub(super) message: Uuid,
    pub(super) input: ReactionRequest,
}

impl Reaction {
    fn operation(&self) -> receipts::Operation {
        let emoji = self.input.emoji.as_bytes();
        let mut digest = Sha256::new();
        digest.update(b"fukulow.reaction.v1");
        digest.update(self.message.as_bytes());
        digest.update((emoji.len() as u64).to_be_bytes());
        digest.update(emoji);
        digest.update([u8::from(self.input.present)]);
        receipts::Operation {
            actor: self.member.0,
            operation_id: self.input.operation_id,
            kind: receipts::Kind::Reaction,
            channel: self.channel,
            target: self.message,
            intent: digest.finalize(),
        }
    }

    async fn resolve(
        &self,
        tx: &mut PgConnection,
        operation: &receipts::Operation,
        snapshot: Snapshot,
        archived: bool,
    ) -> Result<Resolved, MessageError> {
        match receipts::resolve(tx, self.organization, operation).await? {
            receipts::Resolution::Committed(outcome) => {
                let present = outcome.present.ok_or(InternalError::Invariant)?;
                return Ok(Resolved::Canonical(self.response(
                    snapshot,
                    present,
                    outcome.event_seq,
                )?));
            }
            receipts::Resolution::Conflict => return Err(MessageError::OperationConflict),
            receipts::Resolution::New => {}
        }
        if archived {
            return Err(MessageError::ChannelArchived);
        }
        if snapshot.deleted == Some(true) {
            return Err(MessageError::MessageDeleted);
        }
        let emoji_set = ReactionEmojiSet::embedded().map_err(|_| InternalError::Invariant)?;
        if !emoji_set.contains(&self.input.emoji) {
            return Err(MessageError::EmojiUnknown);
        }
        Ok(Resolved::New(snapshot))
    }

    fn response(
        &self,
        snapshot: Snapshot,
        present: bool,
        event_seq: Option<i64>,
    ) -> Result<ReactionResponse, InternalError> {
        Ok(ReactionResponse {
            history_generation: snapshot.generation,
            operation_id: self.input.operation_id,
            message_id: self.message,
            member_id: self.member.0,
            emoji: self.input.emoji.clone(),
            present,
            operation_event_seq: event_seq,
            reactions_version: snapshot.version.ok_or(InternalError::Invariant)?,
            observed_seq: snapshot.observed_seq,
            reactions: snapshot.reactions.0,
            my_reactions: snapshot.own,
            deleted: snapshot.deleted.ok_or(InternalError::Invariant)?,
        })
    }
}

enum Resolved {
    Canonical(ReactionResponse),
    New(Snapshot),
}

pub(super) async fn execute(
    state: AppState,
    request: Reaction,
) -> Result<ReactionResponse, MessageError> {
    let org = request.organization;
    let operation = request.operation();
    let canonical =
        database::organization_read_only(&state.pool, org, async |tx: &mut PgConnection| {
            let snapshot = Snapshot::read(tx, &request, false).await?;
            if request.input.member_id != request.member.0 {
                return Err(MessageError::ReactionNotOwn);
            }
            let archived = snapshot.archived.ok_or(InternalError::Invariant)?;
            match request.resolve(tx, &operation, snapshot, archived).await? {
                Resolved::Canonical(outcome) => Ok(Some(outcome)),
                Resolved::New(_) => Ok(None),
            }
        })
        .await?;
    if let Some(outcome) = canonical {
        return Ok(outcome);
    }

    let delivery = &state.message_delivery;
    delivery
        .reaction_limiter
        .charge((org, request.member.0))
        .map_err(|refusal| match refusal {
            limiter::Refusal::Throttled(seconds) => MessageError::ReactionThrottled(seconds),
            limiter::Refusal::Saturated => MessageError::ReactionLimiterUnavailable,
        })?;
    let waiter = delivery.admission().reserve_send(org, request.channel)?;
    let work = delivery.work.enter();
    tokio::spawn(async move {
        let _work = work;
        let permit = waiter.acquire().await?;
        admission::within_work_deadline(persist(&state, &request, &operation, permit)).await
    })
    .await?
}

enum Prepared {
    Canonical(ReactionResponse),
    Write(ReactionResponse, Option<MessageReactionEvent>),
}

async fn persist(
    state: &AppState,
    request: &Reaction,
    operation: &receipts::Operation,
    permit: admission::SendPermit,
) -> Result<ReactionResponse, MessageError> {
    let org = request.organization;
    let mut tx = commit::Transaction::begin(permit, "BEGIN", Some(org)).await?;
    let (outcome, event) = match prepare(tx.connection_mut()?, request, operation).await {
        Err(error) => {
            tx.rollback().await?;
            return Err(error);
        }
        Ok(Prepared::Canonical(outcome)) => {
            tx.rollback().await?;
            return Ok(outcome);
        }
        Ok(Prepared::Write(outcome, event)) => (outcome, event),
    };
    let Some(event) = event else {
        commit::finish(tx, outcome.operation_id).await?;
        return Ok(outcome);
    };
    let notification = state
        .message_delivery
        .commit_for_publication(tx, outcome.operation_id, org, request.channel, event.seq)
        .await?;
    notification.spawn(state.pool.clone(), ChannelEvent::reaction(event));
    Ok(outcome)
}

async fn prepare(
    tx: &mut PgConnection,
    request: &Reaction,
    operation: &receipts::Operation,
) -> Result<Prepared, MessageError> {
    let org = request.organization;
    let channel = request.channel;
    let (archived, peer) =
        channels::lock_reaction_access(tx, org, request.member, channel, request.input.present)
            .await?;
    commit::lock(tx, org, channel, false).await?;
    let snapshot = Snapshot::read(tx, request, true).await?;
    match request.resolve(tx, operation, snapshot, archived).await? {
        Resolved::Canonical(outcome) => Ok(Prepared::Canonical(outcome)),
        Resolved::New(snapshot) => {
            peer.map_err(dm_error)?;
            prepare_new(tx, request, operation, snapshot).await
        }
    }
}

async fn prepare_new(
    tx: &mut PgConnection,
    request: &Reaction,
    operation: &receipts::Operation,
    snapshot: Snapshot,
) -> Result<Prepared, MessageError> {
    let emoji = &request.input.emoji;
    let present = request.input.present;
    let own = snapshot.own.binary_search(emoji);
    let aggregate = snapshot
        .reactions
        .0
        .binary_search_by(|count| count.emoji.cmp(emoji));
    if present && aggregate.is_err() && snapshot.reactions.0.len() >= MAX_DISTINCT_EMOJI {
        return Err(MessageError::ReactionLimit);
    }
    let changed = own.is_ok() != present;
    let seq = if changed {
        Some(
            snapshot
                .observed_seq
                .checked_add(1)
                .ok_or(InternalError::Invariant)?,
        )
    } else {
        None
    };
    let mut response = request.response(snapshot, present, seq)?;
    let version = seq.unwrap_or(response.reactions_version);
    if !receipts::record(
        tx,
        request.organization,
        operation,
        receipts::Outcome {
            version,
            deleted: false,
            event_seq: seq,
            present: Some(present),
        },
    )
    .await?
    {
        // Matching requests serialize under this Channel's barrier. A winner
        // outside it necessarily conflicts on the receipt's Channel.
        return Err(MessageError::OperationConflict);
    }
    let Some(seq) = seq else {
        return Ok(Prepared::Write(response, None));
    };

    let count = storage::apply(tx, request).await?;
    match own {
        Ok(index) => {
            response.my_reactions.remove(index);
        }
        Err(index) => response.my_reactions.insert(index, emoji.clone()),
    }
    match aggregate {
        Ok(index) if count == 0 => {
            response.reactions.remove(index);
        }
        Ok(index) => response.reactions[index].count = count,
        Err(index) => response.reactions.insert(
            index,
            ReactionCount {
                emoji: emoji.clone(),
                count,
            },
        ),
    }
    response.reactions_version = seq;
    response.observed_seq = seq;
    let event = MessageReactionEvent {
        event_type: MessageEventType::Message,
        kind: ReactionEventKind::Reaction,
        history_generation: response.history_generation,
        channel_id: request.channel,
        seq,
        message_id: request.message,
        actor_member_id: request.member.0,
        emoji: emoji.clone(),
        present,
        operation_id: operation.operation_id,
        reactions_version: seq,
        deleted: false,
        reactions: Some(response.reactions.clone()),
    };
    log::record_reaction(tx, request.organization, &event).await?;
    Ok(Prepared::Write(response, Some(event)))
}
