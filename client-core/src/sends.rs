//! Owns the pending-send lifecycle.

use crate::{engine::Step, history_generation::is_generation_conflict, merge::Source, *};
use fukulow_api::Message;
use std::rc::Rc;

#[cfg(test)]
mod tests;

impl Step<'_> {
    pub(super) fn user_send(
        &mut self,
        id: Uuid,
        client_message_id: Uuid,
        body: String,
        reply_to: Option<Uuid>,
        topic_name: Option<String>,
        reply_root_id: Option<Uuid>,
    ) {
        // ECMAScript trim includes BOM and excludes Unicode NEL.
        if body
            .trim_matches(|ch: char| ch == '\u{feff}' || (ch.is_whitespace() && ch != '\u{85}'))
            .is_empty()
            || (reply_to.is_some() && topic_name.as_ref().is_some_and(|s| !s.is_empty()))
        {
            return;
        }
        let c = self.channel(id);
        if c.state == Availability::Unavailable
            || c.pending
                .iter()
                .any(|p| p.client_message_id == client_message_id)
        {
            return;
        }
        let reply_root_id = reply_to.map(|parent| {
            reply_root_id
                .or_else(|| {
                    c.messages
                        .iter()
                        .find(|m| m.id == parent)
                        .and_then(|m| m.reply_root_id)
                })
                .unwrap_or(parent)
        });
        self.attempt(
            id,
            Pending {
                client_message_id,
                body,
                state: PendingState::Sending,
                evidence: SendEvidence::Fresh,
                request: 0,
                retry_wait: None,
                failure_code: None,
                reply_to,
                topic_name: topic_name.filter(|s| !s.is_empty()),
                reply_root_id,
            },
        );
    }
    pub(super) fn user_retry(&mut self, id: Uuid, client_message_id: Uuid) {
        let c = self.channel(id);
        if c.state != Availability::Unavailable
            && let Some(p) = c
                .pending
                .iter()
                .find(|p| {
                    p.client_message_id == client_message_id && p.state == PendingState::Unknown
                })
                .cloned()
        {
            self.attempt(id, p);
        }
    }
    pub(super) fn user_discard(&mut self, channel: Uuid, client_message_id: Uuid) {
        if let Some(c) = self.core.channel(channel)
            && let Some(p) = c
                .pending
                .iter()
                .find(|p| {
                    p.client_message_id == client_message_id && p.state != PendingState::Sending
                })
                .cloned()
        {
            self.remove_pending_send(channel, &p);
            if p.evidence != SendEvidence::Retired {
                self.send_transition(channel, client_message_id, SendAdmission::Closed);
            }
        }
    }
    fn attempt(&mut self, id: Uuid, mut p: Pending) {
        self.cancel(p.retry_wait);
        self.retire_deadline(p.request);
        let n = self.token();
        p.state = PendingState::Sending;
        p.request = n;
        p.retry_wait = None;
        let c = self.channel(id);
        let late_ack_eligible = c.watched;
        let mut pending = (*c.pending).clone();
        if let Some(index) = pending
            .iter()
            .position(|v| v.client_message_id == p.client_message_id)
        {
            pending[index] = p.clone();
        } else {
            pending.push(p.clone());
        }
        c.pending = Rc::new(pending);
        self.core.requests.insert(
            n,
            Request::Send {
                channel: id,
                client_message_id: p.client_message_id,
                reply_to: p.reply_to,
                stale: false,
                timed_out: false,
                late_ack_eligible,
            },
        );
        self.send_transition(id, p.client_message_id, SendAdmission::Awaiting);
        self.metadata_changed = true;
        self.out.effects.push(Effect::Send {
            history_generation: self.core.session.history_generation,
            id: n,
            channel: id,
            client_message_id: p.client_message_id,
            body: p.body,
            reply_to: p.reply_to,
            topic_name: p.topic_name,
        });
    }
    pub(super) fn send_deadline(&mut self, request: Token) {
        let Some(Request::Send {
            channel,
            client_message_id,
            stale,
            timed_out,
            ..
        }) = self.core.requests.get_mut(&request)
        else {
            return;
        };
        if *timed_out {
            return;
        }
        *timed_out = true;
        self.metadata_changed = true;
        let (id, client_message_id) = (*channel, *client_message_id);
        let stale = *stale;
        if self
            .pending_attempt(id, client_message_id, request)
            .is_none()
        {
            self.retire_deadline(request);
            return;
        }
        if stale {
            return;
        }
        self.send_failure(
            id,
            client_message_id,
            request,
            (Failure::Other("timeout".into()), None, None),
            AccessOutcome::LocalOutcome,
        );
    }

    pub(super) fn retire_late_acks(&mut self, id: Uuid) {
        for request in self.core.requests.values_mut() {
            if let Request::Send {
                channel,
                late_ack_eligible,
                ..
            } = request
                && *channel == id
                && *late_ack_eligible
            {
                *late_ack_eligible = false;
                self.metadata_changed = true;
            }
        }
    }

    fn retire_deadline(&mut self, request: Token) {
        if matches!(
            self.core.requests.get(&request),
            Some(Request::Send {
                timed_out: true,
                ..
            })
        ) {
            self.core.requests.remove(&request);
            self.metadata_changed = true;
        }
    }

    fn pending_attempt(&self, id: Uuid, key: Uuid, request: Token) -> Option<usize> {
        self.core
            .channel(id)?
            .pending
            .iter()
            .position(|p| p.client_message_id == key && p.request == request)
    }

    pub(super) fn send_response(
        &mut self,
        request: Token,
        result: Result<fukulow_api::Message, (Failure, Option<f64>, Option<String>)>,
    ) {
        if !matches!(self.core.requests.get(&request), Some(Request::Send { .. })) {
            return;
        }
        let Some(Request::Send {
            channel: id,
            client_message_id,
            stale,
            reply_to,
            timed_out,
            late_ack_eligible,
        }) = self.core.requests.remove(&request)
        else {
            return;
        };
        self.metadata_changed = true;
        let access = match &result {
            Err((status, _, error)) => access_outcome(
                AccessEndpoint::Send,
                AccessLifetime::request(stale),
                status.http_status(),
                error.as_deref(),
            ),
            Ok(_) if stale => AccessOutcome::Ignored,
            Ok(_) => AccessOutcome::LocalOutcome,
        };
        match access {
            AccessOutcome::AccountEnded => {
                if !stale {
                    self.channel(id);
                }
                return self.stop(true);
            }
            AccessOutcome::OrganizationUnavailable => return self.organization_unavailable(),
            AccessOutcome::Ignored => return,
            _ => {}
        }
        if timed_out
            && (!late_ack_eligible
                || self
                    .pending_attempt(id, client_message_id, request)
                    .is_none()
                || result.is_err())
        {
            return;
        }
        if matches!(&result, Err((status, _, error)) if is_generation_conflict(status.http_status(), error.as_deref()))
        {
            self.reset_history(None);
            return;
        }
        match result {
            Ok(message) => {
                // The receipt returns current canonical state, so body and Topic may differ
                // from the original request after an Edit, Delete or Move.
                if message.channel_id != id
                    || message.sender != self.core.session.self_id
                    || message.client_message_id != client_message_id
                    || message.reply_to != reply_to
                {
                    if !timed_out {
                        self.send_failure(
                            id,
                            client_message_id,
                            request,
                            (Failure::Other("mismatched_ack".into()), None, None),
                            AccessOutcome::LocalOutcome,
                        );
                    }
                    return;
                }
                if !self.accept_generation(message.history_generation) {
                    return;
                }
                self.merge(id, vec![message], Source::Ack);
                self.reconcile(id, false);
            }
            Err(failure) => self.send_failure(id, client_message_id, request, failure, access),
        }
    }

    fn send_failure(
        &mut self,
        id: Uuid,
        client_message_id: Uuid,
        request: Token,
        (status, delay, error): (Failure, Option<f64>, Option<String>),
        access: AccessOutcome,
    ) {
        let Some(index) = self.pending_attempt(id, client_message_id, request) else {
            return;
        };
        let mut pending = (*self.channel(id).pending).clone();
        let p = &mut pending[index];
        if status == Failure::Status(429) {
            self.cancel(p.retry_wait);
            let n = self.token();
            let delay = delay
                .filter(|d| {
                    d.is_finite()
                        && d.fract() == 0.0
                        && *d >= 1000.0
                        && *d <= 9_007_199_254_740_991.0
                })
                .unwrap_or(1000.0) as u64;
            self.core.timers.insert(
                n,
                Timer {
                    purpose: Purpose::SendRetry,
                    channel: Some(id),
                    client_message_id: Some(client_message_id),
                },
            );
            p.state = PendingState::Throttled;
            p.retry_wait = Some(n);
            self.out.effects.push(Effect::Wait {
                id: n,
                purpose: Purpose::SendRetry,
                channel: Some(id),
                delay_ms: Some(delay),
                attempt: None,
            });
        } else {
            p.state = if access == AccessOutcome::LocalRefusal {
                PendingState::Failed
            } else {
                PendingState::Unknown
            };
            p.failure_code = error;
        }
        let (admission, attempt) = match p.state {
            PendingState::Throttled => (SendAdmission::Throttled, None),
            PendingState::Failed if p.evidence == SendEvidence::Uncertain => {
                (SendAdmission::Unknown, Some(SendAdmission::Refused))
            }
            PendingState::Failed => (SendAdmission::Refused, None),
            _ => {
                p.evidence = SendEvidence::Uncertain;
                (SendAdmission::Unknown, None)
            }
        };
        self.out.send_transitions.push(SendTransition {
            channel_id: id,
            client_message_id,
            admission,
            confirmation: SendConfirmation::Unconfirmed,
            attempt,
        });
        self.channel(id).pending = Rc::new(pending);
    }
    pub(super) fn send_retry_elapsed(
        &mut self,
        channel: Uuid,
        id: Token,
        client_message_id: Option<Uuid>,
    ) {
        let c = self.channel(channel);
        if c.state != Availability::Unavailable
            && let Some(p) = c
                .pending
                .iter()
                .find(|p| {
                    Some(p.client_message_id) == client_message_id
                        && p.retry_wait == Some(id)
                        && p.state == PendingState::Throttled
                })
                .cloned()
        {
            self.attempt(channel, p);
        }
    }
    pub(super) fn settle(&mut self, id: Uuid, records: &[Message]) {
        let self_id = self.core.session.self_id;
        let generation = self.core.session.history_generation;
        let pending = self.channel(id).pending.clone();
        for p in pending
            .iter()
            .filter(|p| p.evidence != SendEvidence::Retired)
        {
            let Some(message) = records.iter().find(|m| {
                m.client_message_id == p.client_message_id
                    && m.channel_id == id
                    && m.sender == self_id
                    && Some(m.history_generation) == generation
            }) else {
                continue;
            };
            self.remove_pending_send(id, p);
            self.out.send_transitions.push(SendTransition {
                channel_id: id,
                client_message_id: message.client_message_id,
                admission: SendAdmission::Admitted,
                confirmation: SendConfirmation::Confirmed {
                    message_id: message.id,
                },
                attempt: None,
            });
        }
    }
    fn remove_pending_send(&mut self, id: Uuid, p: &Pending) {
        self.cancel(p.retry_wait);
        self.retire_deadline(p.request);
        Rc::make_mut(&mut self.channel(id).pending)
            .retain(|other| other.client_message_id != p.client_message_id);
    }
    fn send_transition(
        &mut self,
        channel_id: Uuid,
        client_message_id: Uuid,
        admission: SendAdmission,
    ) {
        self.out.send_transitions.push(SendTransition {
            channel_id,
            client_message_id,
            admission,
            confirmation: SendConfirmation::Unconfirmed,
            attempt: None,
        });
    }
    pub(super) fn close_send_transitions(&mut self, id: Uuid, pending: &[Pending]) {
        for p in pending
            .iter()
            .filter(|p| p.evidence != SendEvidence::Retired)
        {
            self.send_transition(id, p.client_message_id, SendAdmission::Closed);
        }
    }
    pub(super) fn interrupt_pending_sends(
        &mut self,
        id: Uuid,
        pending: &[Pending],
    ) -> Rc<Vec<Pending>> {
        let mut pending = pending.to_vec();
        for p in &mut pending {
            self.cancel(p.retry_wait);
            p.retry_wait = None;
            if matches!(p.state, PendingState::Sending | PendingState::Throttled) {
                self.send_transition(id, p.client_message_id, SendAdmission::Unknown);
                p.state = PendingState::Unknown;
                p.evidence = SendEvidence::Uncertain;
            }
        }
        Rc::new(pending)
    }
    pub(super) fn fail_pending_sends(&mut self, pending: &[Pending]) -> Rc<Vec<Pending>> {
        let mut pending = pending.to_vec();
        for p in &mut pending {
            self.cancel(p.retry_wait);
            p.state = PendingState::Failed;
            p.evidence = SendEvidence::Retired;
            p.retry_wait = None;
        }
        Rc::new(pending)
    }
}
