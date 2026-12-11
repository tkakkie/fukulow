//! Own the CPU and memory reservations for pre-admission Message writes.

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering::Relaxed},
};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore},
    task::AbortHandle,
    time::{Instant, timeout_at},
};
use uuid::Uuid;

use super::super::{
    MessageError, SendMessageRequest,
    admission::{SendLane, SendPermit},
    mentions,
    search::extractor::{Terms, normalize},
};
use crate::{observability, shutdown::Work};

#[cfg(test)]
mod tests;
#[cfg(test)]
pub(in crate::messages) use tests::pause_preparation;

const WORKERS: usize = 2;
// Pinned expansion: 4,000 × 18 = 72,000 scalars (e.g. U+FDFA), 143,997 windows.
// A compact set is at most 288,000 UTF-8 bytes + 575,988 bytes of packed offsets.
// Charge 2 MiB per retained set. Mapping, decomposition, stable sort scratch,
// composition and UTF-8 output each take <=288,000 bytes, then window emission
// needs only the output plus offsets. Eight tickets bound this stage to 16 MiB.
// An Edit takes one ticket per body. Each of W writer permits (four by default)
// covers up to two sets for Edit and one for Send or Delete. Allow 10 MiB each
// through persistence for the compact set, transient array borrows (up
// to 2,303,952 bytes on 64-bit) and SQLx's argument/write buffers (array data
// <=2,303,972 bytes per set, before capacity rounding). The active budget grew
// from 16 + 10W to 16 + 20W MiB (56 to 96 MiB at W=4), excluding original
// request buffers, allocator overhead and idle driver caches.
const RETAINED: usize = 8;

#[derive(Clone)]
pub(in crate::messages) struct Preparation {
    workers: Arc<Semaphore>,
    retained: Arc<Semaphore>,
}

impl Default for Preparation {
    fn default() -> Self {
        Self {
            workers: Arc::new(Semaphore::new(WORKERS)),
            retained: Arc::new(Semaphore::new(RETAINED)),
        }
    }
}

pub(in crate::messages) struct Prepared<T> {
    payload: T,
    lane: SendLane,
    retained: Retained,
}

pub(super) struct Retained {
    memory: OwnedSemaphorePermit,
    _work: crate::shutdown::Guard,
}

pub(super) struct PreparedSend {
    pub(super) input: SendMessageRequest,
    pub(super) terms: Terms,
    pub(super) targets: Vec<Uuid>,
}

impl<T> Prepared<T> {
    pub(in crate::messages) async fn admit(self) -> Result<(SendPermit, T), MessageError> {
        self.admit_with(None).await
    }

    pub(super) async fn admit_with(
        self,
        group: Option<&crate::messages::fifo::Ticket>,
    ) -> Result<(SendPermit, T), MessageError> {
        let permit = self.lane.admit_with(group).await?;
        // The global writer permit now bounds the term sets through persistence.
        drop(self.retained.memory);
        Ok((permit, self.payload))
    }
}

impl Preparation {
    pub(super) async fn prepare(
        &self,
        lane: SendLane,
        input: SendMessageRequest,
        work: &Work,
    ) -> Result<Prepared<PreparedSend>, MessageError> {
        self.prepare_with(lane, work, 1, Self::send_job(input))
            .await
    }

    fn send_job(
        input: SendMessageRequest,
    ) -> impl FnOnce(&AtomicBool) -> Option<PreparedSend> + Send + 'static {
        move |stopped| {
            #[cfg(test)]
            tests::before_extract(input.client_message_id);
            let terms = extract(&input.body, stopped)?;
            let targets = mentions::extract(&input.body);
            #[cfg(test)]
            {
                super::super::tests::search::terms_extracted(input.client_message_id);
                tests::after_extract(input.client_message_id);
            }
            Some(PreparedSend {
                input,
                terms,
                targets,
            })
        }
    }

    pub(super) async fn prepare_group(
        &self,
        lane: SendLane,
        work: &Work,
        inputs: Vec<((Uuid, i64), SendMessageRequest)>,
    ) -> Result<Prepared<Vec<((Uuid, i64), PreparedSend)>>, MessageError> {
        let bytes = inputs
            .iter()
            .map(|(_, input)| group_bytes(&input.body))
            .sum();
        let tickets = group_tickets(bytes).ok_or(crate::database::InternalError::Invariant)?;
        self.prepare_with(lane, work, tickets, move |stopped| {
            inputs
                .into_iter()
                .map(|(tag, input)| Some((tag, Self::send_job(input)(stopped)?)))
                .collect()
        })
        .await
    }

    pub(in crate::messages) async fn prepare_delete(
        &self,
        lane: SendLane,
        work: &Work,
        body: String,
        #[cfg(test)] key: Uuid,
    ) -> Result<Prepared<Terms>, MessageError> {
        self.prepare_with(lane, work, 1, move |stopped| {
            #[cfg(test)]
            tests::before_extract(key);
            extract(&body, stopped)
        })
        .await
    }

    pub(in crate::messages) async fn prepare_edit(
        &self,
        lane: SendLane,
        work: &Work,
        old: String,
        new: String,
        #[cfg(test)] key: Uuid,
    ) -> Result<Prepared<(Terms, Terms)>, MessageError> {
        // Each Edit reserves two sets from the same preparation budget.
        self.prepare_with(lane, work, 2, move |stopped| {
            #[cfg(test)]
            tests::before_extract(key);
            let terms = (extract(&old, stopped)?, extract(&new, stopped)?);
            #[cfg(test)]
            tests::after_extract(key);
            Some(terms)
        })
        .await
    }

    async fn prepare_with<T: Send + 'static>(
        &self,
        lane: SendLane,
        work: &Work,
        sets: u32,
        prepare: impl FnOnce(&AtomicBool) -> Option<T> + Send + 'static,
    ) -> Result<Prepared<T>, MessageError> {
        let deadline = lane.deadline();
        let records_expiry = lane.records_expiry();
        let result = timeout_at(deadline, self.run(lane, work, sets, prepare)).await;
        match result {
            Ok(result) if Instant::now() < deadline => result,
            _ => {
                if records_expiry {
                    observability::admission(observability::Admission::SendPreparation);
                }
                Err(MessageError::AdmissionRejected)
            }
        }
    }

    async fn run<T: Send + 'static>(
        &self,
        lane: SendLane,
        work: &Work,
        sets: u32,
        prepare: impl FnOnce(&AtomicBool) -> Option<T> + Send + 'static,
    ) -> Result<Prepared<T>, MessageError> {
        let deadline = lane.deadline();
        // A timed-out FIFO head can advance while the cancelled worker winds down.
        // The legacy lane stays in the worker through cancellation as before.
        let (ordered_lane, legacy_lane) = if lane.is_ordered() {
            (Some(lane), None)
        } else {
            (None, Some(lane))
        };
        let (payload, legacy_lane, retained) = self
            .schedule(work, sets, deadline, legacy_lane, prepare)
            .await?;
        let lane = ordered_lane
            .or(legacy_lane)
            .ok_or(crate::database::InternalError::Invariant)?;
        Ok(Prepared {
            payload,
            lane,
            retained,
        })
    }

    pub(super) async fn prepare_retry(
        &self,
        work: &Work,
        deadline: Instant,
        input: SendMessageRequest,
    ) -> Result<(PreparedSend, Retained), MessageError> {
        let (payload, _, retained) = self
            .schedule(work, 1, deadline, None, Self::send_job(input))
            .await?;
        Ok((payload, retained))
    }

    async fn schedule<T: Send + 'static>(
        &self,
        work: &Work,
        sets: u32,
        deadline: Instant,
        legacy_lane: Option<SendLane>,
        prepare: impl FnOnce(&AtomicBool) -> Option<T> + Send + 'static,
    ) -> Result<(T, Option<SendLane>, Retained), MessageError> {
        let retained = self
            .retained
            .clone()
            .acquire_many_owned(sets)
            .await
            .map_err(|_| MessageError::PreparationFailed)?;
        let worker = self
            .workers
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| MessageError::PreparationFailed)?;
        if Instant::now() >= deadline {
            return Err(MessageError::AdmissionRejected);
        }
        let stopped = Arc::new(AtomicBool::new(false));
        let check = stopped.clone();
        // Register before dispatch while the outer write is still counted. A
        // cancelled join leaves the job counted until its reservations drop.
        let scheduled = (
            worker,
            legacy_lane,
            Retained {
                memory: retained,
                _work: work.enter(),
            },
        );
        let job = tokio::task::spawn_blocking(move || {
            // Keep the reservations together on early exit so the legacy lane
            // drops before the drain guard.
            let reservations = scheduled;
            let payload = prepare(&check).filter(|_| !check.load(Relaxed))?;
            let (_worker, legacy_lane, retained) = reservations;
            Some((payload, legacy_lane, retained))
        });
        let _cancel = CancelJob {
            stopped,
            abort: job.abort_handle(),
        };
        job.await
            .map_err(|_| MessageError::PreparationFailed)?
            .ok_or(MessageError::AdmissionRejected)
    }
}

// Budget by normalized upper bound, including two windows per scalar, their
// borrowed and encoded arrays, SQLx buffer growth, and Mention tuples.
const GROUP_ENVELOPE: usize = 10 * 1024 * 1024;
pub(in crate::messages) const GROUP_BYTE_CAP: usize = 2 * GROUP_ENVELOPE;

pub(in crate::messages) fn group_bytes(body: &str) -> usize {
    use super::super::search::extractor::MAX_DECOMPOSED_PER_SCALAR;
    let scalars = if body.is_ascii() {
        body.len()
    } else {
        body.chars().count() * MAX_DECOMPOSED_PER_SCALAR
    };
    1024 + 128 * scalars
}

fn group_tickets(bytes: usize) -> Option<u32> {
    match bytes.div_ceil(GROUP_ENVELOPE) {
        1 => Some(1),
        2 => Some(2),
        _ => None,
    }
}

fn extract(body: &str, cancelled: &AtomicBool) -> Option<Terms> {
    let stopped = || cancelled.load(Relaxed);
    Terms::new(normalize(body, stopped)?, stopped)
}

struct CancelJob {
    stopped: Arc<AtomicBool>,
    abort: AbortHandle,
}

impl Drop for CancelJob {
    fn drop(&mut self) {
        self.stopped.store(true, Relaxed);
        // Abort queued blocking jobs; a running job observes the flag itself.
        self.abort.abort();
    }
}
