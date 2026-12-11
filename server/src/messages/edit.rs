pub(super) mod storage;

use fukulow_api::{EditMessageRequest, MessageMutationResponse, MessageStateKind};
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use uuid::Uuid;

use super::{
    ChannelEvent, Message, MessageError, admission, commit,
    error::dm_error,
    log, mutation_target, receipts,
    search::{SearchEngine, extractor::Terms},
};
use crate::{
    AppState, channels,
    database::{self, InternalError},
};

pub(super) struct Edit {
    pub(super) organization: Uuid,
    pub(super) member: (Uuid, i64),
    pub(super) channel: Uuid,
    pub(super) message: Uuid,
    pub(super) input: EditMessageRequest,
}

impl Edit {
    fn operation(&self) -> receipts::Operation {
        let mut digest = Sha256::new();
        digest.update(b"fukulow.edit.v1");
        digest.update(self.input.expected_version.to_be_bytes());
        digest.update(self.input.body.as_bytes());
        receipts::Operation {
            actor: self.member.0,
            operation_id: self.input.operation_id,
            kind: receipts::Kind::Edit,
            channel: self.channel,
            target: self.message,
            intent: digest.finalize(),
        }
    }

    fn response(&self, version: i64, message: Message) -> MessageMutationResponse {
        MessageMutationResponse {
            operation_id: self.input.operation_id,
            outcome_version: version,
            outcome_deleted: false,
            message,
        }
    }
}

enum Resolved {
    Canonical(Box<MessageMutationResponse>),
    New(String),
}

async fn resolve(
    tx: &mut PgConnection,
    request: &Edit,
    operation: &receipts::Operation,
    archived: bool,
) -> Result<Resolved, MessageError> {
    let snapshot = mutation_target::snapshot(tx, request.organization, operation).await?;
    if request
        .input
        .history_generation
        .is_some_and(|generation| generation != snapshot.generation)
    {
        return Err(MessageError::HistoryGenerationChanged);
    }
    if snapshot.sender != request.member.0 {
        return Err(MessageError::EditNotAllowed);
    }
    match snapshot.receipt {
        receipts::Resolution::Conflict => return Err(MessageError::OperationConflict),
        receipts::Resolution::Committed(outcome) => {
            if outcome.deleted || snapshot.version < outcome.version {
                return Err(InternalError::Invariant.into());
            }
            let current = storage::current(tx, request).await?;
            return Ok(Resolved::Canonical(Box::new(
                request.response(outcome.version, current),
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
    Ok(Resolved::New(snapshot.body()?))
}

pub(super) async fn execute(
    state: AppState,
    request: Edit,
) -> Result<MessageMutationResponse, MessageError> {
    let org = request.organization;
    let channel = request.channel;
    let operation = request.operation();
    let preflight = database::organization_read_only(&state.pool, org, async |tx| {
        let archived =
            match channels::channel_access_in_snapshot(tx, org, request.member, channel).await? {
                channels::LockedAccess::Visible { archived, .. } => archived,
                channels::LockedAccess::OrganizationUnavailable => {
                    return Err(MessageError::OrganizationUnavailable);
                }
                channels::LockedAccess::ChannelUnavailable => return Err(MessageError::NotFound),
            };
        resolve(tx, &request, &operation, archived).await
    })
    .await?;
    let old = match preflight {
        Resolved::Canonical(outcome) => return Ok(*outcome),
        Resolved::New(body) => body,
    };
    #[cfg(test)]
    super::tests::history::pause(operation.operation_id, "edit_preflight").await;
    let delivery = &state.message_delivery;
    delivery.send_limiter.charge((org, request.member.0))?;
    let mut waiter = delivery.admission().reserve_send(org, channel)?;
    let work = delivery.handoff_writer(&mut waiter);
    tokio::spawn(async move {
        let _work = work;
        let delivery = &state.message_delivery;
        let lane = waiter.enter_channel().await?;
        let (permit, terms) = if old == request.input.body {
            (lane.admit().await?, None)
        } else {
            let (permit, terms) = delivery
                .send_preparation
                .prepare_edit(
                    lane,
                    &delivery.work,
                    old,
                    request.input.body.clone(),
                    #[cfg(test)]
                    operation.operation_id,
                )
                .await?
                .admit()
                .await?;
            (permit, Some(terms))
        };
        admission::within_work_deadline(persist(&state, &request, &operation, permit, terms)).await
    })
    .await?
}

enum Write {
    Canonical(MessageMutationResponse),
    Receipt(MessageMutationResponse),
    Event(MessageMutationResponse),
}

async fn persist(
    state: &AppState,
    request: &Edit,
    operation: &receipts::Operation,
    permit: admission::SendPermit,
    terms: Option<(Terms, Terms)>,
) -> Result<MessageMutationResponse, MessageError> {
    let org = request.organization;
    let channel = request.channel;
    let mut tx = commit::Transaction::begin(permit, "BEGIN", Some(org)).await?;
    match prepare(tx.connection_mut()?, request, operation, terms.as_ref()).await {
        Ok(Write::Canonical(outcome)) => {
            tx.rollback().await?;
            Ok(outcome)
        }
        Ok(Write::Receipt(outcome)) => {
            commit::finish(tx, operation.operation_id).await?;
            Ok(outcome)
        }
        Ok(Write::Event(outcome)) => {
            let seq = outcome.outcome_version;
            let notification = state
                .message_delivery
                .commit_for_publication(tx, operation.operation_id, org, channel, seq)
                .await?;
            let mut message = outcome.message.clone();
            message.my_reactions = None;
            if message.reactions_version == Some(0) {
                message.reactions_version = None;
                message.reactions = None;
            }
            notification.spawn(
                state.pool.clone(),
                ChannelEvent::message_state(seq, MessageStateKind::Edit, message),
            );
            Ok(outcome)
        }
        Err(error) => {
            tx.rollback().await?;
            Err(error)
        }
    }
}

async fn prepare(
    tx: &mut PgConnection,
    request: &Edit,
    operation: &receipts::Operation,
    terms: Option<&(Terms, Terms)>,
) -> Result<Write, MessageError> {
    let org = request.organization;
    let channel = request.channel;
    let (archived, peer) =
        channels::lock_message_access_with_peer_check(tx, org, request.member, channel, true)
            .await?;
    commit::lock(tx, org, channel, false).await?;
    let body = match resolve(tx, request, operation, archived).await? {
        Resolved::Canonical(outcome) => return Ok(Write::Canonical(*outcome)),
        Resolved::New(body) => body,
    };
    peer.map_err(dm_error)?;

    // The locked version still matches preflight, so the extracted terms match the old body.
    let changed = body != request.input.body;
    let version = if changed {
        log::next_mutation_position(tx, org, channel).await?
    } else {
        request.input.expected_version
    };
    if !receipts::record(
        tx,
        org,
        operation,
        receipts::Outcome {
            version,
            deleted: false,
            event_seq: changed.then_some(version),
            present: None,
        },
    )
    .await?
    {
        return Err(MessageError::OperationConflict);
    }
    if !changed {
        return Ok(Write::Receipt(
            request.response(version, storage::current(tx, request).await?),
        ));
    }
    let (old, new) = terms.ok_or(InternalError::Invariant)?;
    storage::overwrite(tx, request, version).await?;
    let message = storage::current(tx, request).await?;
    log::record_body_mutation(tx, org, operation, version).await?;
    SearchEngine::index_edit(tx, org, &message, old, new).await?;
    Ok(Write::Event(request.response(version, message)))
}
