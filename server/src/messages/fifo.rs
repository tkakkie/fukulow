//! Dispatch reserved writers in enqueue order per Organization/Channel.

mod formation;
mod metrics;

#[cfg(test)]
pub(super) use formation::FORMATION_GATES;
pub(super) use formation::GROUP_CAP;

use crate::{
    lock_ignoring_poison,
    observability::{self, Admission},
};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{Notify, oneshot},
    time::{Instant, timeout_at},
};
use uuid::Uuid;

use super::{MessageError, admission::SEND_ADMISSION_WAIT, send::batch::Job};

type Key = (Uuid, Uuid);

#[derive(Default)]
pub(super) struct Dispatcher(Mutex<Queue>);

#[derive(Default)]
struct Queue {
    lanes: HashMap<Key, Lane>,
    next_ticket: u64,
    depth: usize,
    sample: metrics::Sample,
}

struct Lane {
    active: Option<u64>,
    pending: VecDeque<Entry>,
    arrivals: Arc<Notify>,
}

struct Entry {
    id: u64,
    enqueued: Instant,
    wake: Option<oneshot::Sender<Instant>>,
    job: Option<Job>,
}

impl Lane {
    fn wake_head(&mut self) {
        if self.active.is_none()
            && let Some(wake) = self.pending.front_mut().and_then(|entry| entry.wake.take())
        {
            let _ = wake.send(Instant::now());
        }
    }
}

/// A ticket goes with the reservation until admission, then with the physical
/// permits through checkout cleanup. Its drop advances only its own Channel.
pub(super) struct Ticket {
    dispatcher: Arc<Dispatcher>,
    key: Key,
    id: u64,
    enqueued: Instant,
    ready: oneshot::Receiver<Instant>,
    kind: Kind,
}

#[derive(Clone, Copy)]
enum Kind {
    Group,
    Move,
    Singleton,
}

impl Dispatcher {
    #[cfg(test)]
    pub(super) fn depth(&self) -> usize {
        lock_ignoring_poison(&self.0).depth
    }

    pub(super) fn enqueue(self: &Arc<Self>, key: Key) -> Ticket {
        self.push(key, None)
    }

    pub(super) fn enqueue_send(self: &Arc<Self>, key: Key, job: Job) -> Ticket {
        self.push(key, Some(job))
    }

    fn push(self: &Arc<Self>, key: Key, job: Option<Job>) -> Ticket {
        let (wake, ready) = oneshot::channel();
        let mut queue = lock_ignoring_poison(&self.0);
        let enqueued = Instant::now();
        let id = queue.next_ticket;
        queue.next_ticket = id.wrapping_add(1);
        let lane = queue.lanes.entry(key).or_insert_with(|| Lane {
            active: None,
            pending: VecDeque::new(),
            arrivals: Arc::new(Notify::new()),
        });
        let kind = if job.is_some() {
            Kind::Group
        } else {
            Kind::Singleton
        };
        lane.pending.push_back(Entry {
            id,
            enqueued,
            wake: Some(wake),
            job,
        });
        lane.wake_head();
        lane.arrivals.notify_one();
        queue.depth += 1;
        let depth = queue.depth;
        queue.sample.observe_depth(depth);
        Ticket {
            dispatcher: self.clone(),
            key,
            id,
            enqueued,
            ready,
            kind,
        }
    }

    pub(super) async fn report_periodically(self: Arc<Self>) {
        let interval = Duration::from_secs(1);
        let mut last = Instant::now();
        let mut ticks = tokio::time::interval_at(last + interval, interval);
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut sequence = 0_u64;
        loop {
            ticks.tick().await;
            let now = Instant::now();
            let (sample, depth) = {
                let mut queue = lock_ignoring_poison(&self.0);
                let depth = queue.depth;
                let sample = std::mem::take(&mut queue.sample);
                queue.sample.observe_depth(depth);
                (sample, depth)
            };
            sequence = sequence.saturating_add(1);
            sample.emit(sequence, depth, now - last);
            last = now;
        }
    }
}

impl Ticket {
    pub(super) fn deadline(&self) -> Instant {
        self.enqueued + SEND_ADMISSION_WAIT
    }

    pub(super) async fn enter(&mut self) -> Result<(), MessageError> {
        let deadline = self.deadline();
        let result = timeout_at(deadline, &mut self.ready).await;
        let now = Instant::now();
        if !matches!(result, Ok(Ok(_))) || now >= deadline {
            observability::admission(Admission::SendChannel);
            return Err(MessageError::AdmissionRejected);
        }
        let dispatcher = self.dispatcher.clone();
        let mut queue = lock_ignoring_poison(&dispatcher.0);
        let lane = queue.lanes.get_mut(&self.key);
        if let Some(lane) = lane
            && lane.active.is_none()
            && lane
                .pending
                .front()
                .is_some_and(|entry| entry.id == self.id)
        {
            lane.pending.pop_front();
            lane.active = Some(self.id);
            queue.depth -= 1;
            queue.sample.record_wait(now - self.enqueued);
            queue.sample.record_turn(self.key);
            Ok(())
        } else {
            Err(crate::database::InternalError::Invariant.into())
        }
    }

    pub(super) fn record_group(&self, fresh: usize) {
        lock_ignoring_poison(&self.dispatcher.0)
            .sample
            .record_group(fresh);
    }

    pub(super) fn idle(&self) -> Idle {
        Idle {
            dispatcher: self.dispatcher.clone(),
            started: Instant::now(),
        }
    }

    pub(super) fn mark_move(&mut self) {
        self.kind = Kind::Move;
    }

    pub(super) fn record_fallback_commit(&self) {
        lock_ignoring_poison(&self.dispatcher.0)
            .sample
            .record_fallback_commit();
    }

    pub(super) fn hold(&self) -> Hold {
        Hold {
            dispatcher: self.dispatcher.clone(),
            started: Instant::now(),
            kind: self.kind,
        }
    }
}

pub(super) struct Idle {
    dispatcher: Arc<Dispatcher>,
    started: Instant,
}

impl Drop for Idle {
    fn drop(&mut self) {
        lock_ignoring_poison(&self.dispatcher.0)
            .sample
            .record_idle(self.started.elapsed());
    }
}

pub(super) struct Hold {
    dispatcher: Arc<Dispatcher>,
    started: Instant,
    kind: Kind,
}

impl Drop for Hold {
    fn drop(&mut self) {
        lock_ignoring_poison(&self.dispatcher.0)
            .sample
            .record_hold(self.started.elapsed(), self.kind);
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        let removed = {
            let mut queue = lock_ignoring_poison(&self.dispatcher.0);
            let Some(lane) = queue.lanes.get_mut(&self.key) else {
                return;
            };
            let removed = if lane.active == Some(self.id) {
                lane.active = None;
                None
            } else {
                lane.pending
                    .iter()
                    .position(|entry| entry.id == self.id)
                    .and_then(|index| lane.pending.remove(index))
            };
            lane.wake_head();
            if lane.active.is_none() && lane.pending.is_empty() {
                queue.lanes.remove(&self.key);
            }
            if removed.is_some() {
                queue.depth -= 1;
                queue.sample.record_wait(self.enqueued.elapsed());
            }
            removed
        };
        if let Some(job) = removed.and_then(|entry| entry.job) {
            job.expire(Admission::SendChannel);
        }
    }
}

#[cfg(test)]
mod tests;
