//! Select a consecutive, live, byte-bounded Send prefix.

use super::*;
use crate::messages::send::preparation::GROUP_BYTE_CAP;

pub(in crate::messages) const GROUP_CAP: usize = 8;
const FILL_TARGET: usize = 7;
const MAX_WAIT: Duration = Duration::from_millis(8);

enum Selection {
    Ready(usize),
    Fill(usize),
}

fn select(pending: &VecDeque<Entry>) -> Selection {
    let mut count = 0;
    let mut bytes = 0;
    for entry in pending {
        let Some(job) = &entry.job else {
            return Selection::Ready(count);
        };
        bytes += job.bytes();
        if bytes > GROUP_BYTE_CAP {
            return Selection::Ready(count.max(1));
        }
        count += 1;
        if count == GROUP_CAP {
            return Selection::Ready(count);
        }
    }
    if (2..FILL_TARGET).contains(&count) && bytes < GROUP_BYTE_CAP {
        Selection::Fill(count)
    } else {
        Selection::Ready(count)
    }
}

#[cfg(test)]
pub(in crate::messages) static FORMATION_GATES: crate::test_support::Gates<Uuid> =
    crate::test_support::Gates::new();

impl Ticket {
    pub(in crate::messages) async fn collect(&mut self) -> Vec<(Instant, Job)> {
        // Collected followers have their wake sender dropped. Their timer can race
        // selection, but only the owner that removes an entry can settle its job.
        let Ok(Ok(granted)) = timeout_at(self.deadline(), &mut self.ready).await else {
            return Vec::new();
        };

        #[cfg(test)]
        {
            let client = {
                let queue = lock_ignoring_poison(&self.dispatcher.0);
                queue
                    .lanes
                    .get(&self.key)
                    .and_then(|lane| lane.pending.front())
                    .and_then(|entry| entry.job.as_ref())
                    .and_then(Job::client)
            };
            if let Some(client) = client {
                FORMATION_GATES.pause(client).await;
            }
        }
        let began = Instant::now();
        let deadline = (granted + MAX_WAIT).min(self.deadline());
        loop {
            let arrivals = {
                let dispatcher = self.dispatcher.clone();
                let mut queue = lock_ignoring_poison(&dispatcher.0);
                let Some(lane) = queue.lanes.get_mut(&self.key) else {
                    return Vec::new();
                };
                let now = Instant::now();
                if now >= self.deadline() {
                    queue.sample.record_idle(now - began);
                    return Vec::new();
                }
                let count = match select(&lane.pending) {
                    Selection::Ready(count) => Some(count),
                    Selection::Fill(count) if now >= deadline => Some(count),
                    Selection::Fill(_) => None,
                };
                if let Some(count) = count {
                    lane.active = Some(self.id);
                    // With a live head, later enqueue deadlines are still live.
                    let jobs: Vec<_> = lane
                        .pending
                        .drain(..count)
                        .filter_map(|entry| {
                            Some((entry.enqueued + SEND_ADMISSION_WAIT, entry.job?))
                        })
                        .collect();
                    queue.depth -= count;
                    for (expires, _) in &jobs {
                        queue
                            .sample
                            .record_wait(now - (*expires - SEND_ADMISSION_WAIT));
                    }
                    queue.sample.record_idle(now - began);
                    queue.sample.record_turn(self.key);
                    return jobs;
                }
                lane.arrivals.clone()
            };
            if Instant::now() < deadline {
                let _ = timeout_at(deadline, arrivals.notified()).await;
            }
        }
    }
}
