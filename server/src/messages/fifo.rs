//! Dispatch one reserved writer at a time in enqueue order per Organization/Channel.

mod metrics;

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
    sync::oneshot,
    time::{Instant, timeout_at},
};
use uuid::Uuid;

use super::{MessageError, admission::SEND_ADMISSION_WAIT};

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
    head: u64,
    pending: VecDeque<(u64, oneshot::Sender<()>)>,
}

/// A ticket goes with the reservation until admission, then with the physical
/// permits through checkout cleanup. Its drop advances only its own Channel.
pub(super) struct Ticket {
    dispatcher: Arc<Dispatcher>,
    key: Key,
    id: u64,
    enqueued: Instant,
    ready: oneshot::Receiver<()>,
    started: Option<Instant>,
}

impl Dispatcher {
    #[cfg(test)]
    pub(super) fn depth(&self) -> usize {
        lock_ignoring_poison(&self.0).depth
    }

    pub(super) fn enqueue(self: &Arc<Self>, key: Key) -> Ticket {
        let (wake, ready) = oneshot::channel();
        let mut queue = lock_ignoring_poison(&self.0);
        let enqueued = Instant::now();
        let id = queue.next_ticket;
        queue.next_ticket = id.wrapping_add(1);
        if let Some(lane) = queue.lanes.get_mut(&key) {
            lane.pending.push_back((id, wake));
        } else {
            queue.lanes.insert(
                key,
                Lane {
                    head: id,
                    pending: VecDeque::new(),
                },
            );
            let _ = wake.send(());
        }
        let depth = queue.depth + 1;
        queue.depth = depth;
        queue.sample.observe_depth(depth);
        Ticket {
            dispatcher: self.clone(),
            key,
            id,
            enqueued,
            ready,
            started: None,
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
        if !matches!(result, Ok(Ok(()))) || now >= deadline {
            observability::admission(Admission::SendChannel);
            return Err(MessageError::AdmissionRejected);
        }
        self.started = Some(now);
        let mut queue = lock_ignoring_poison(&self.dispatcher.0);
        queue.depth -= 1;
        queue.sample.record_wait(now - self.enqueued);
        queue.sample.record_turn(self.key);
        Ok(())
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        let mut queue = lock_ignoring_poison(&self.dispatcher.0);
        if let Some(started) = self.started {
            queue.sample.record_hold(started.elapsed());
        } else {
            queue.depth -= 1;
            queue.sample.record_wait(self.enqueued.elapsed());
        }
        if let Some(lane) = queue.lanes.get_mut(&self.key) {
            if lane.head != self.id {
                lane.pending.retain(|(id, _)| *id != self.id);
            } else if let Some((next, wake)) = lane.pending.pop_front() {
                lane.head = next;
                let _ = wake.send(());
            } else {
                queue.lanes.remove(&self.key);
            }
        }
    }
}

#[cfg(test)]
mod tests;
