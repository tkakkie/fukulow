//! Deterministic Message sync policy. The owner supplies all I/O results and timer ticks.
mod access;
pub mod activity_reads;
pub mod activity_routing;
#[cfg(any(feature = "wasm", test))]
mod boundary_delta;
pub mod detached_sends;
pub mod dm_fence;
mod engine;
mod history_generation;
mod merge;
pub mod reply_counts;
mod responses;
mod retention;
mod sends;
mod socket_replies;
#[cfg(any(feature = "wasm", test))]
mod step_json;
mod sync_delay;
#[cfg(test)]
mod test_support;
mod transitions;
mod types;
#[cfg(feature = "wasm")]
mod wasm;
pub use access::{AccessEndpoint, AccessLifetime, AccessOutcome, access_outcome};
pub use history_generation::{HistoryObservation, HistoryObservationResult};
pub use sync_delay::sync_delay;
pub use types::*;

use std::collections::BTreeMap;
use uuid::Uuid;

/// Owns protocol state. There is deliberately no whole-State serialization API.
pub struct Core {
    pub(crate) session: SessionView,
    pub(crate) move_epoch: Token,
    pub(crate) channels: BTreeMap<Uuid, ChannelView>,
    pub(crate) channel_order: Vec<Uuid>,
    pub(crate) requests: BTreeMap<Token, Request>,
    pub(crate) timers: BTreeMap<Token, Timer>,
    socket_replies: socket_replies::SocketReplies,
    membership_probe_pending: bool,
    organization_history_issue: Option<Token>,
}
impl Core {
    pub fn new(self_id: Uuid) -> Self {
        Self {
            session: SessionView {
                history_generation: None,
                history_epoch: 0,
                self_id,
                organization: Organization::Available,
                session: Session::SignedIn,
                running: false,
                next: 1,
                connection: None,
                connected: false,
                reconnect_attempt: 0,
                reconnect_wait: None,
            },
            move_epoch: 0,
            channels: BTreeMap::new(),
            channel_order: Vec::new(),
            requests: BTreeMap::new(),
            timers: BTreeMap::new(),
            socket_replies: socket_replies::SocketReplies::default(),
            membership_probe_pending: false,
            organization_history_issue: None,
        }
    }
    pub fn session(&self) -> &SessionView {
        &self.session
    }
    pub fn channel(&self, id: Uuid) -> Option<&ChannelView> {
        self.channels.get(&id)
    }
    pub fn request(&self, id: Token) -> Option<&Request> {
        self.requests.get(&id)
    }
    pub fn request_count(&self) -> usize {
        self.requests.len()
    }
    pub fn timer(&self, id: Token) -> Option<&Timer> {
        self.timers.get(&id)
    }
    pub fn has_pending(&self) -> bool {
        self.channels.iter().any(|(_, c)| !c.pending.is_empty())
    }
    pub fn step(&mut self, input: StepInput) -> StepResult {
        engine::Step::new(self).run(input)
    }
}
