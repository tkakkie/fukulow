//! Transfer reserved HTTP Sends to a detached FIFO group.

use tokio::{sync::oneshot, time::Instant};

use super::{group, preparation};
use crate::{
    AppState,
    database::InternalError,
    messages::{MessageError, admission::SendWaiter, fifo, limiter},
    observability::{self, Admission},
    shutdown::Guard,
};

pub(in crate::messages) struct Job {
    send: Option<group::Send>,
    bytes: usize,
    waiter: Option<SendWaiter>,
    lead: limiter::Lead,
    reply: oneshot::Sender<group::Outcome>,
    _work: Guard,
}

impl Job {
    pub(in crate::messages) fn new(
        waiter: SendWaiter,
        sender: (uuid::Uuid, i64),
        input: crate::messages::SendMessageRequest,
        lead: limiter::Lead,
        work: Guard,
    ) -> (Self, oneshot::Receiver<group::Outcome>) {
        let (reply, response) = oneshot::channel();
        let bytes = preparation::group_bytes(&input.body);
        let job = Self {
            send: Some(group::Send { sender, input }),
            bytes,
            waiter: Some(waiter),
            lead,
            reply,
            _work: work,
        };
        (job, response)
    }

    #[cfg(test)]
    pub(in crate::messages) fn client(&self) -> Option<uuid::Uuid> {
        self.send.as_ref().map(|send| send.input.client_message_id)
    }

    pub(in crate::messages) fn bytes(&self) -> usize {
        self.bytes
    }

    pub(in crate::messages) fn expire(self, phase: Admission) {
        observability::admission(phase);
        self.refuse(MessageError::AdmissionRejected);
    }

    fn refuse(mut self, error: MessageError) {
        drop(self.waiter.take());
        self.lead.refuse(error.replay());
        let _ = self.reply.send(Err(error));
    }

    fn settle(self, outcome: group::Outcome) {
        let failure = outcome.as_ref().err();
        self.lead.settle(
            failure.is_some_and(MessageError::send_outcome_unknown),
            failure.map(MessageError::replay),
        );
        let _ = self.reply.send(outcome);
    }
}

pub(super) async fn submit(
    state: AppState,
    dispatcher: &std::sync::Arc<fifo::Dispatcher>,
    waiter: SendWaiter,
    send: group::Send,
    lead: limiter::Lead,
) -> group::Outcome {
    let key = waiter.key();
    let work = state.message_delivery.work.enter();
    let (job, response) = Job::new(waiter, send.sender, send.input, lead, work);
    let turn = dispatcher.enqueue_send(key, job);
    let execution = execute(state, turn);
    #[cfg(test)]
    let execution = crate::database::test_inherit_acquisitions(execution);
    tokio::spawn(execution);
    response.await.map_err(|_| InternalError::Unavailable)?
}

async fn execute(state: AppState, mut turn: fifo::Ticket) {
    let mut selected = turn.collect().await;
    let Some(deadline) = selected.iter().map(|(deadline, _)| *deadline).max() else {
        return;
    };
    let Some(waiter) = selected.first().and_then(|(_, job)| job.waiter.as_ref()) else {
        return;
    };
    let scope = waiter.key();
    let lane = waiter.group_lane(deadline, &turn);
    let mut jobs = Vec::with_capacity(selected.len());
    let mut inputs = Vec::with_capacity(selected.len());
    for (deadline, mut job) in selected.drain(..) {
        let Some(send) = job.send.take() else {
            job.refuse(InternalError::Invariant.into());
            continue;
        };
        jobs.push((deadline, Some(job)));
        inputs.push((send.sender, send.input));
    }

    let delivery = &state.message_delivery;
    let prepared = while_live(
        &mut jobs,
        Admission::SendPreparation,
        delivery
            .send_preparation
            .prepare_group(lane, &delivery.work, inputs),
    )
    .await;
    let admitted = match prepared {
        Some(Ok(prepared)) => {
            while_live(
                &mut jobs,
                Admission::SendGlobal,
                prepared.admit_with(Some(&turn)),
            )
            .await
        }
        Some(Err(error)) => Some(Err(error)),
        None => None,
    };
    let Some(result) = admitted else { return };
    let (permit, prepared) = match result {
        Ok(admitted) => admitted,
        Err(error) => {
            let replay = error.replay();
            let mut live = jobs.into_iter().filter_map(|(_, job)| job);
            if let Some(first) = live.next() {
                first.refuse(error);
            }
            for job in live {
                job.refuse(replay.replay());
            }
            return;
        }
    };
    let (mut jobs, prepared): (Vec<_>, Vec<_>) = jobs
        .into_iter()
        .zip(prepared)
        .filter_map(|((_, job), input)| {
            let mut job = job?;
            drop(job.waiter.take());
            job.lead.executing();
            Some((Some(job), input))
        })
        .unzip();
    if jobs.is_empty() {
        return;
    }
    group::persist_prepared(&state, scope, prepared, permit, turn, |index, outcome| {
        if let Some(job) = jobs[index].take() {
            job.settle(outcome);
        }
    })
    .await;
}

async fn while_live<T>(
    jobs: &mut [(Instant, Option<Job>)],
    phase: Admission,
    operation: impl Future<Output = Result<T, MessageError>>,
) -> Option<Result<T, MessageError>> {
    let mut operation = std::pin::pin!(operation);
    loop {
        // An older reservation can expire while younger tickets still have time.
        let next = expire_jobs(jobs, phase)?;
        tokio::select! {
            biased;
            _ = tokio::time::sleep_until(next) => {}
            result = &mut operation => {
                expire_jobs(jobs, phase)?;
                return Some(result);
            }
        }
    }
}

fn expire_jobs(jobs: &mut [(Instant, Option<Job>)], phase: Admission) -> Option<Instant> {
    let now = Instant::now();
    let mut next = None;
    for (deadline, job) in jobs {
        if *deadline <= now {
            if let Some(job) = job.take() {
                job.expire(phase);
            }
        } else if job.is_some() {
            next = Some(next.map_or(*deadline, |next: Instant| next.min(*deadline)));
        }
    }
    next
}

#[cfg(test)]
mod tests;
