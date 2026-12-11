use axum::{
    extract::{Path, State, rejection::PathRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use uuid::Uuid;

use super::{
    Message, MessageError, SendMessageRequest, guards::check_visibility, limiter, no_store_json,
    topics,
};
use crate::{
    AppState,
    auth::{ApiJson, ErrorBody, SendAuth},
    channels,
};

mod admitted;
mod auth;
pub(super) mod batch;
mod group;
mod preflight;
pub(super) mod preparation;
mod receipt;
#[cfg(test)]
pub(super) use admitted::existing;
pub(super) use admitted::persist;
#[cfg(test)]
pub(super) use group::{AFTER_PROBE, BEFORE_FALLBACK};
pub(super) use receipt::committed;

/// Send a Message, optionally joining/creating a Topic by name in the same transaction.
/// For all sends, Account Session authentication precedes input validation (400/413/415),
/// which precedes organization_unavailable (404) and Channel authorization, then the
/// per-Member send limit (429), then admission (503).
/// The session supplies organization and sender. A successful retry returns the same
/// canonical message with 201, allocating no new sequence and publishing no new event.
/// A reused client_message_id with different body, Channel, normalized Topic name or reply target returns 409.
#[utoipa::path(post, path = "/api/v1/orgs/{org}/channels/{id}/messages", request_body = SendMessageRequest,
    params(("org" = Uuid, Path, description = "Organization id"), ("id" = Uuid, Path, description = "Channel id")),
    security(("cookie" = []), ("bearer" = [])),
    responses((status = 201, description = "Confirmed Message; an idempotent retry returns the same Message and sequence", body = Message),
        (status = 400, description = "Malformed Organization id, Channel id or Message JSON; body must be 1..=4000 scalars, nonblank and NUL-free; topic_name must be 1..=60 scalars, NUL-free and have no surrounding str::trim whitespace; topic_id is forbidden; reply_to with topic_name gives reply_topic_not_allowed; accessible DMs reject non-null Topic intent with dm_topics_not_allowed", body = ErrorBody),
        (status = 401, description = "Missing, invalid, expired, or revoked Account Session credential", body = ErrorBody),
        (status = 404, description = "organization_unavailable for an unavailable Organization; otherwise Channel does not exist or is private and the caller is not a member; reply_parent_not_found for an unknown, uncommitted or foreign Organization/Channel parent", body = ErrorBody),
        (status = 409, description = "history_generation_changed; Client message id reused with different body, Channel, normalized Topic name or reply target; channel_archived; new Reply to a deleted parent: message_deleted; new DM send: dm_peer_deactivated or dm_peer_access_lapsed", body = ErrorBody),
        (status = 413, description = "Message send request body exceeds the size limit", body = ErrorBody),
        (status = 415, description = "Sending a Message requires an application/json content type", body = ErrorBody),
        (status = 429, description = "send_rate_limited: the per-(Organization, Member) send limit (burst 10, 1 per second) is exhausted; checked after Channel authorization and before admission; nothing was charged, queued or persisted; retry after the delay with the same request and client_message_id", body = ErrorBody,
            headers(("Retry-After" = inline(crate::auth::RetryAfterSeconds), description = "Whole seconds until the next token; at least 1"))),
        (status = 500, description = "Database or worker failure while resolving the session, checking Channel visibility, or persisting the Message, including unknown COMMIT outcome or the 10 second database-work deadline; retry with the same client_message_id", body = ErrorBody),
        (status = 503, description = "A send preflight connection timeout returns send admission unavailable before the charge. A full send admission queue or expired 30 second admission wait returns the same error (Retry-After 1 through 5, jittered for all three). A full send-limiter tracking cap returns send limiter unavailable (Retry-After 1, nothing charged). Persistence has not started; retry with the same client_message_id", body = ErrorBody,
            headers(("Retry-After" = inline(crate::auth::RetryAfterSeconds), description = "Retry delay in seconds, at least 1")))))]
pub async fn send_message(
    State(state): State<AppState>,
    SendAuth(auth): SendAuth,
    path: Result<Path<(Uuid, Uuid)>, PathRejection>,
    ApiJson(input): ApiJson<SendMessageRequest>,
) -> Result<Response, MessageError> {
    let Path((_, channel_id)) = path.map_err(|_| MessageError::InvalidInput)?;
    input.validate()?;
    let auth = auth.ok_or(MessageError::OrganizationUnavailable)?;
    let organization_id = auth.identity.organization.organization_id;
    let sender = (auth.identity.member.id, auth.membership_revision);
    let pool = &state.send_preflight_pool;
    #[cfg(test)]
    crate::messages::tests::send_preflight::before_checkout(input.client_message_id).await;
    let mut checkout = preflight::acquire(pool).await?;
    check_visibility(
        channels::is_visible_on(&mut checkout, organization_id, sender, channel_id).await?,
    )?;
    let mut checkout = Some(checkout);
    let limiter = &state.message_delivery.send_limiter;
    let key = (organization_id, sender.0, input.client_message_id);
    let intent = send_intent(channel_id, &input);
    let canonical = async || committed(pool, organization_id, sender, channel_id, &input).await;
    // One execution per key at a time; waiters take no charge or slot. Identical
    // requests settle with that execution; another intent never inherits its failure (S6).
    let mut lead = loop {
        let (mut settled, identical) = match limiter.begin(key, intent) {
            Ok(limiter::Begin::Leader(lead)) => break lead,
            Ok(limiter::Begin::Wait(settled, identical)) => (settled, identical),
            Err(limiter::Refusal::Saturated) => {
                // A committed retry still answers canonically at the tracking cap (S5).
                let message = match checkout.take() {
                    Some(mut checkout) => {
                        receipt::committed_on(
                            &mut checkout,
                            organization_id,
                            sender,
                            channel_id,
                            &input,
                        )
                        .await?
                    }
                    None => canonical().await?,
                };
                return match message {
                    Some(message) => Ok(created(message)),
                    None => Err(MessageError::LimiterSaturated),
                };
            }
            Err(refusal) => return Err(refusal.into()),
        };
        drop(checkout.take());
        let _ = settled.changed().await;
        let outcome = settled.borrow().clone();
        #[cfg(test)]
        crate::messages::tests::send_preflight::after_wait(input.client_message_id).await;
        if let limiter::Settled::Refused(refusal) = &outcome
            && identical
        {
            if let Some(message) = canonical().await? {
                return Ok(created(message));
            }
            return Err(refusal.replay());
        }
        if let limiter::Settled::Executed(failure) = outcome {
            if let Some(message) = canonical().await? {
                return Ok(created(message));
            }
            if let Some(failure) = failure.filter(|_| identical) {
                return Err(failure.replay());
            }
        }
    };
    let checkout = match checkout {
        Some(checkout) => checkout,
        None => preflight::acquire(pool).await?,
    };
    // A committed retry answers before the charge and admission (S5).
    let (canonical, grouped) =
        if state.message_delivery.send_dispatcher().is_some() && group::main_timeline(&input) {
            preflight::check_main_timeline(checkout, organization_id, sender, channel_id, &input)
                .await?
        } else {
            (
                preflight::check(checkout, organization_id, sender, channel_id, &input).await?,
                false,
            )
        };
    if let Some(message) = canonical {
        return Ok(created(message));
    }
    lead.charge()?;
    #[cfg(test)]
    limiter::charged(input.client_message_id).await;
    let admission = state.message_delivery.admission();
    let mut waiter = match admission.reserve_send(organization_id, channel_id) {
        Ok(waiter) => waiter,
        Err(refusal) => {
            // Identical waiters share this refusal rather than each paying again.
            lead.refuse(refusal.replay());
            return Err(refusal);
        }
    };
    if grouped && let Some(dispatcher) = state.message_delivery.send_dispatcher().cloned() {
        let message = batch::submit(
            state,
            &dispatcher,
            waiter,
            group::Send { sender, input },
            lead,
        )
        .await?;
        return Ok(created(message));
    }
    // Finish persistence even if the HTTP caller disconnects; notification is detached.
    let work = state.message_delivery.handoff_writer(&mut waiter);
    let execution = async move {
        let _work = work;
        lead.executing();
        let result = persist(&state, organization_id, sender, channel_id, input, waiter).await;
        let failure = result.as_ref().err();
        let unknown = failure.is_some_and(MessageError::send_outcome_unknown);
        lead.settle(unknown, failure.map(MessageError::replay));
        result
    };
    #[cfg(test)]
    let execution = crate::database::test_inherit_acquisitions(execution);
    let message = tokio::spawn(execution).await??;
    Ok(created(message))
}

/// Digest of what a send asks for, before normalization: requests that differ only
/// in Topic-name spelling are treated as different and each executes on its own.
fn send_intent(channel_id: Uuid, input: &SendMessageRequest) -> limiter::Intent {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::hash::DefaultHasher::new();
    (channel_id, &input.body, &input.topic_name, input.reply_to).hash(&mut hasher);
    hasher.finish()
}

fn created(message: Message) -> Response {
    (StatusCode::CREATED, no_store_json(message)).into_response()
}

pub(super) trait ValidateSendMessage {
    fn validate(&self) -> Result<(), MessageError>;
}

impl ValidateSendMessage for SendMessageRequest {
    fn validate(&self) -> Result<(), MessageError> {
        if self.reply_to.is_some() && self.topic_name.is_some() {
            return Err(MessageError::ReplyTopicNotAllowed);
        }
        if !valid_body(&self.body)
            || self
                .topic_name
                .as_ref()
                .is_some_and(|name| !topics::valid_name(name))
        {
            return Err(MessageError::InvalidInput);
        }
        Ok(())
    }
}

pub(super) fn valid_body(body: &str) -> bool {
    !body.contains('\0') && !body.trim().is_empty() && body.chars().count() <= 4000
}
