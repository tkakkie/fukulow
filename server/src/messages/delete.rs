mod storage;

use fukulow_api::{DeleteMessageRequest, MessageMutationResponse, MessageStateKind};
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use uuid::Uuid;

use super::{
    ChannelEvent, Message, MessageError, admission, commit, log, receipts,
    search::{delete_terms, extractor},
    topics,
};
use crate::{
    AppState,
    auth::{Action, Actor, Resource, authorize},
    channels,
    database::{self, InternalError},
};

pub(super) struct Delete {
    pub(super) organization: Uuid,
    pub(super) member: (Uuid, i64),
    pub(super) channel: Uuid,
    pub(super) message: Uuid,
    pub(super) input: DeleteMessageRequest,
}

impl Delete {
    fn operation(&self) -> receipts::Operation {
        let mut digest = Sha256::new();
        digest.update(b"fukulow.delete.v1");
        digest.update(self.input.expected_version.to_be_bytes());
        receipts::Operation {
            actor: self.member.0,
            operation_id: self.input.operation_id,
            kind: receipts::Kind::Delete,
            channel: self.channel,
            target: self.message,
            intent: digest.finalize(),
        }
    }
}

enum Resolved {
    Canonical(MessageMutationResponse),
    New(storage::Snapshot),
}

async fn resolve(
    tx: &mut PgConnection,
    request: &Delete,
    (actor, resource, archived): (Actor, Resource, bool),
) -> Result<Resolved, MessageError> {
    let snapshot = storage::snapshot(tx, request.organization, &request.operation()).await?;
    if request
        .input
        .history_generation
        .is_some_and(|generation| generation != snapshot.generation)
    {
        return Err(MessageError::HistoryGenerationChanged);
    }
    if snapshot.sender != request.member.0
        && !authorize(actor, Action::MoveChain { owns_chain: false }, resource).allowed
    {
        return Err(MessageError::DeleteNotAllowed);
    }
    match snapshot.receipt {
        receipts::Resolution::Conflict => return Err(MessageError::OperationConflict),
        receipts::Resolution::Committed(outcome) => {
            if !outcome.deleted || !snapshot.deleted || snapshot.version < outcome.version {
                return Err(InternalError::Invariant.into());
            }
            return Ok(Resolved::Canonical(response(
                request,
                outcome.version,
                snapshot.tombstone()?,
            )));
        }
        receipts::Resolution::New => {}
    }
    if archived {
        return Err(MessageError::ChannelArchived);
    }
    if snapshot.deleted {
        return Err(MessageError::MessageDeleted);
    }
    if snapshot.version != request.input.expected_version {
        return Err(MessageError::VersionConflict);
    }
    Ok(Resolved::New(snapshot))
}

fn visible(access: channels::LockedAccess) -> Result<(Actor, Resource, bool), MessageError> {
    match access {
        channels::LockedAccess::Visible {
            actor,
            resource,
            archived,
        } => Ok((actor, resource, archived)),
        channels::LockedAccess::OrganizationUnavailable => {
            Err(MessageError::OrganizationUnavailable)
        }
        channels::LockedAccess::ChannelUnavailable => Err(MessageError::NotFound),
    }
}

pub(super) async fn execute(
    state: AppState,
    request: Delete,
) -> Result<MessageMutationResponse, MessageError> {
    let org = request.organization;
    let channel = request.channel;
    let preflight = database::organization_read_only(&state.pool, org, async |tx| {
        let access = channels::channel_access_in_snapshot(tx, org, request.member, channel).await?;
        resolve(tx, &request, visible(access)?).await
    })
    .await?;
    let body = match preflight {
        Resolved::Canonical(outcome) => return Ok(outcome),
        Resolved::New(snapshot) => snapshot.body()?,
    };
    #[cfg(test)]
    super::tests::history::pause(request.input.operation_id, "delete_preflight").await;
    let delivery = &state.message_delivery;
    delivery.send_limiter.charge((org, request.member.0))?;
    let waiter = delivery.admission().reserve_send(org, channel)?;
    let work = delivery.work.enter();
    tokio::spawn(async move {
        let _work = work;
        let permit = waiter.acquire().await?;
        admission::within_work_deadline(async {
            // Keep the writer permit and shutdown guard until blocking extraction ends,
            // even if the async work deadline expires.
            let extraction = state.message_delivery.work.enter();
            let (permit, terms) = tokio::task::spawn_blocking(move || {
                let _extraction = extraction;
                let normalized =
                    extractor::normalize(&body, || false).ok_or(InternalError::Invariant)?;
                let terms =
                    extractor::Terms::new(normalized, || false).ok_or(InternalError::Invariant)?;
                Ok::<_, InternalError>((permit, terms))
            })
            .await??;
            persist(&state, &request, permit, &terms).await
        })
        .await
    })
    .await?
}

async fn persist(
    state: &AppState,
    request: &Delete,
    permit: admission::SendPermit,
    terms: &extractor::Terms,
) -> Result<MessageMutationResponse, MessageError> {
    let org = request.organization;
    let channel = request.channel;
    let mut tx = commit::Transaction::begin(permit, "BEGIN", Some(org)).await?;
    let outcome = match prepare(tx.connection_mut()?, request, terms).await {
        Ok(ResolvedWrite::New(outcome)) => outcome,
        Ok(ResolvedWrite::Canonical(outcome)) => {
            tx.rollback().await?;
            return Ok(outcome);
        }
        Err(error) => {
            tx.rollback().await?;
            return Err(error);
        }
    };

    let seq = outcome.outcome_version;
    let delivery = &state.message_delivery;
    let notification = delivery
        .commit_for_publication(tx, outcome.operation_id, org, channel, seq)
        .await?;
    delivery
        .channel_access
        .activity
        .message_mutated(state.pool.clone(), org, channel, seq);
    notification.spawn(
        state.pool.clone(),
        ChannelEvent::message_state(seq, MessageStateKind::Delete, outcome.message.clone()),
    );
    Ok(outcome)
}

enum ResolvedWrite {
    Canonical(MessageMutationResponse),
    New(MessageMutationResponse),
}

async fn prepare(
    tx: &mut PgConnection,
    request: &Delete,
    terms: &extractor::Terms,
) -> Result<ResolvedWrite, MessageError> {
    let org = request.organization;
    let channel = request.channel;
    let access = visible(
        channels::lock_channel_access(
            tx,
            org,
            request.member,
            channel,
            channels::ChannelLock::Share,
        )
        .await?,
    )?;
    commit::lock(tx, org, channel, false).await?;
    let snapshot = match resolve(tx, request, access).await? {
        Resolved::Canonical(outcome) => return Ok(ResolvedWrite::Canonical(outcome)),
        Resolved::New(snapshot) => snapshot,
    };
    // The version still matches preflight, so the extracted terms belong to this body.
    let seq = log::next_mutation_position(tx, org, channel).await?;
    if !receipts::record(
        tx,
        org,
        &request.operation(),
        receipts::Outcome {
            version: seq,
            deleted: true,
            event_seq: Some(seq),
            present: None,
        },
    )
    .await?
    {
        return Err(MessageError::OperationConflict);
    }
    let tombstone = storage::tombstone(tx, request, snapshot.generation, seq).await?;
    if tombstone.topic_id.is_some() {
        topics::repair_membership(tx, org, channel, tombstone.topic_id, None, 1).await?;
    }
    log::record_delete(
        tx,
        org,
        channel,
        request.member.0,
        request.input.operation_id,
        request.message,
        seq,
    )
    .await?;
    delete_terms::remove(tx, org, &tombstone, terms).await?;
    Ok(ResolvedWrite::New(response(request, seq, tombstone)))
}

fn response(request: &Delete, version: i64, tombstone: Message) -> MessageMutationResponse {
    MessageMutationResponse {
        operation_id: request.input.operation_id,
        outcome_version: version,
        outcome_deleted: true,
        message: tombstone,
    }
}
