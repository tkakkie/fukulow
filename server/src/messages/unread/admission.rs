use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{sync::oneshot, time::Instant};
use uuid::Uuid;

use crate::{
    lock_ignoring_poison,
    observability::{self, Admission, channel_list_admission::Stats},
};

mod queue;
use queue::Queue;

#[cfg(test)]
mod tests;

const RUNNING_LIMIT: usize = 6;
const GLOBAL_WAITER_LIMIT: usize = 128;
const ORGANIZATION_WAITER_LIMIT: usize = 64;
const MEMBER_WAITER_LIMIT: usize = 8;
const WAIT_LIMIT: Duration = Duration::from_secs(1);

type WaiterId = u64;

#[derive(Clone, Copy)]
struct Scope {
    organization: Uuid,
    member: Uuid,
}

#[derive(Clone)]
pub struct ChannelListAdmission {
    limit: usize,
    state: Arc<Mutex<State>>,
}

impl Default for ChannelListAdmission {
    fn default() -> Self {
        Self {
            limit: RUNNING_LIMIT,
            state: Arc::default(),
        }
    }
}

#[derive(Default)]
struct State {
    running: usize,
    queue: Queue,
    waiters: HashMap<WaiterId, Waiter>,
    last_id: WaiterId,
    stats: Stats,
}

enum Waiter {
    Queued {
        scope: Scope,
        signal: oneshot::Sender<()>,
        entered: Instant,
    },
    Granted,
}

enum Entry {
    Ready(Ticket),
    Waiting {
        guard: WaiterGuard,
        signal: oneshot::Receiver<()>,
        deadline: Instant,
    },
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::messages) enum Refusal {
    GlobalQueue,
    OrganizationQueue,
    MemberQueue,
    Expired,
}

impl Refusal {
    pub(super) fn record(&self) {
        observability::admission(match self {
            Self::GlobalQueue => Admission::ChannelListGlobalQueue,
            Self::OrganizationQueue => Admission::ChannelListOrganizationQueue,
            Self::MemberQueue => Admission::ChannelListMemberQueue,
            Self::Expired => Admission::ChannelListWaitExpired,
        });
    }
}

impl ChannelListAdmission {
    pub(in crate::messages) async fn enter(
        &self,
        organization: Uuid,
        member: Uuid,
    ) -> Result<Ticket, Refusal> {
        self.begin(Scope {
            organization,
            member,
        })?
        .wait()
        .await
    }

    fn begin(&self, scope: Scope) -> Result<Entry, Refusal> {
        let mut state = lock_ignoring_poison(&self.state);
        if state.running < self.limit && state.queue.len() == 0 {
            state.running += 1;
            let running = state.running;
            state.stats.admit_immediately(running);
            return Ok(Entry::Ready(Ticket(self.clone())));
        }

        state.queue.check_caps(scope)?;
        let (signal, receiver) = oneshot::channel();
        let entered = Instant::now();
        let id = state.next_id();
        state.queue.push(scope, id);
        state.waiters.insert(
            id,
            Waiter::Queued {
                scope,
                signal,
                entered,
            },
        );
        let waiting = state.queue.len();
        state.stats.observe_waiting(waiting);
        Ok(Entry::Waiting {
            guard: WaiterGuard {
                admission: self.clone(),
                id: Some(id),
            },
            signal: receiver,
            deadline: entered + WAIT_LIMIT,
        })
    }

    pub async fn report_periodically(&self) {
        observability::channel_list_admission::report_periodically(|| {
            let mut state = lock_ignoring_poison(&self.state);
            let (running, waiting) = (state.running, state.queue.len());
            state.stats.cut(running, waiting)
        })
        .await;
    }
}

#[cfg(test)]
impl ChannelListAdmission {
    pub(in crate::messages) fn test_with_limit(limit: usize) -> Self {
        Self {
            limit,
            ..Self::default()
        }
    }

    pub(in crate::messages) fn test_occupancy(&self) -> (usize, usize) {
        let state = lock_ignoring_poison(&self.state);
        (state.running, state.queue.len())
    }
}

impl Entry {
    async fn wait(self) -> Result<Ticket, Refusal> {
        match self {
            Self::Ready(ticket) => Ok(ticket),
            Self::Waiting {
                guard,
                signal,
                deadline,
            } => {
                // The signal only wakes the future. The table decides ownership
                // even if the timeout and the handoff are both ready.
                let _ = tokio::time::timeout_at(deadline, signal).await;
                guard.into_ticket()
            }
        }
    }
}

impl State {
    fn next_id(&mut self) -> WaiterId {
        loop {
            self.last_id = self.last_id.wrapping_add(1);
            if !self.waiters.contains_key(&self.last_id) {
                return self.last_id;
            }
        }
    }

    fn release_locked(&mut self) {
        if let Some(id) = self.queue.pop()
            && let Some(waiter) = self.waiters.get_mut(&id)
            && let Waiter::Queued {
                signal, entered, ..
            } = std::mem::replace(waiter, Waiter::Granted)
        {
            self.stats.record_wait(entered.elapsed());
            // Drop may already have closed the receiver. The guard still owns
            // this table entry and releases the grant under the same lock.
            let _ = signal.send(());
        } else {
            self.running -= 1;
        }
    }
}

pub(in crate::messages) struct Ticket(ChannelListAdmission);

impl Drop for Ticket {
    fn drop(&mut self) {
        lock_ignoring_poison(&self.0.state).release_locked();
    }
}

struct WaiterGuard {
    admission: ChannelListAdmission,
    id: Option<WaiterId>,
}

impl WaiterGuard {
    fn into_ticket(mut self) -> Result<Ticket, Refusal> {
        let mut state = lock_ignoring_poison(&self.admission.state);
        match self
            .id
            .take()
            .and_then(|id| state.waiters.remove(&id).map(|waiter| (id, waiter)))
        {
            Some((_, Waiter::Granted)) => {
                state.stats.admitted_after_wait += 1;
                Ok(Ticket(self.admission.clone()))
            }
            Some((id, Waiter::Queued { scope, entered, .. })) => {
                state.queue.remove(scope, id);
                state.stats.record_wait(entered.elapsed());
                state.stats.expired += 1;
                Err(Refusal::Expired)
            }
            None => Err(Refusal::Expired),
        }
    }
}

impl Drop for WaiterGuard {
    fn drop(&mut self) {
        let Some(id) = self.id else { return };
        let mut state = lock_ignoring_poison(&self.admission.state);
        match state.waiters.remove(&id) {
            Some(Waiter::Queued { scope, entered, .. }) => {
                state.queue.remove(scope, id);
                state.stats.record_wait(entered.elapsed());
                state.stats.cancelled_waiters += 1;
            }
            Some(Waiter::Granted) => {
                state.stats.granted_then_dropped += 1;
                state.release_locked();
            }
            None => {}
        }
    }
}
