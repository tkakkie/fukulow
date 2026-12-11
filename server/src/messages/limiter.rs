//! Per-(Organization, Member) send limiter and bounded duplicate tracking (#306).
//! State is in-process and bounded; numbers and memory estimates are in
//! `docs/decisions/messages.md`.
use crate::lock_ignoring_poison;

mod bucket;
mod reaction;
#[cfg(test)]
pub(super) use bucket::MAX_BUCKETS;
use bucket::{Buckets, configured_value};
pub use reaction::ReactionLimit;
pub(super) use reaction::ReactionLimiter;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use tokio::sync::watch;
use uuid::Uuid;

/// Production default burst capacity and initial balance, in tokens.
pub(crate) const BURST: u64 = 10;
/// Production default refill, in tokens per second.
pub(crate) const REFILL_PER_SECOND: u64 = 1;
pub(crate) const MAX_PENDING: usize = 10_000;
pub(crate) const MAX_WAITERS: usize = 16;
pub(crate) const UNKNOWN_TTL: Duration = Duration::from_secs(120);

/// (Organization, Member).
type Sender = (Uuid, Uuid);
/// (Organization, Member, client_message_id).
pub(crate) type Key = (Uuid, Uuid, Uuid);
/// Digest of a send's intent (Channel, body, Topic name, reply target): only an
/// identical request shares another's execution or free retry.
pub(crate) type Intent = u64;

/// Bucket size and refill. Only the operator sets it (`FUKULOW_SEND_BURST`,
/// `FUKULOW_SEND_REFILL_PER_SECOND`); it changes no other limiter rule.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SendLimit {
    burst: u64,
    refill_per_second: u64,
}

impl Default for SendLimit {
    fn default() -> Self {
        Self {
            burst: BURST,
            refill_per_second: REFILL_PER_SECOND,
        }
    }
}

impl SendLimit {
    /// Unset values keep the default; anything else must be an integer in 1..=1,000,000.
    pub fn configured(
        burst: Option<&str>,
        refill_per_second: Option<&str>,
    ) -> Result<Self, String> {
        Ok(Self {
            burst: configured_value(burst, "FUKULOW_SEND_BURST", BURST)?,
            refill_per_second: configured_value(
                refill_per_second,
                "FUKULOW_SEND_REFILL_PER_SECOND",
                REFILL_PER_SECOND,
            )?,
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    /// Over the limit: whole seconds until the next token, at least 1.
    Throttled(u64),
    /// A tracking cap was reached: 503 with `Retry-After: 1`, nothing charged.
    Saturated,
}

/// How the request that held a key ended, as its identical waiters see it.
#[derive(Clone)]
pub(crate) enum Settled {
    InFlight,
    /// Ended before persistence started: nothing ran, so a waiter begins again.
    Released,
    /// Persistence ran: waiters settle with it (its failure, if any) and never
    /// execute or pay again.
    Executed(Option<Arc<super::MessageError>>),
    /// Past the limiter but refused before persistence (admission): an identical
    /// waiter ends with this refusal instead of paying again; another intent
    /// begins again.
    Refused(Arc<super::MessageError>),
}

enum Pending {
    /// Followers subscribe; the leader publishes how it settled, then drops it.
    InFlight(watch::Sender<Settled>, Intent),
    /// The outcome of a charged COMMIT is unknown: one free retry of the same
    /// intent until the deadline.
    Unknown(Instant, Intent),
}

#[derive(Default)]
struct Inner {
    buckets: Buckets,
    pending: HashMap<Key, Pending>,
}

#[derive(Clone, Default)]
pub(crate) struct SendLimiter {
    inner: Arc<Mutex<Inner>>,
    limit: SendLimit,
    #[cfg(test)]
    test: Arc<Mutex<TestControl>>,
}

/// Tests use a fake clock that moves only by `advance`, and charge only when a
/// test enforces the limit, so unrelated send tests are not throttled.
#[cfg(test)]
struct TestControl {
    now: Instant,
    enforced: bool,
}

#[cfg(test)]
impl Default for TestControl {
    fn default() -> Self {
        Self {
            now: Instant::now(),
            enforced: false,
        }
    }
}

pub(crate) enum Begin {
    /// This request executes the send for its key.
    Leader(Lead),
    /// A request with this key is in flight: wait for it to settle. `true` when
    /// its intent is identical, so its execution's outcome is this request's too.
    Wait(watch::Receiver<Settled>, bool),
}

impl SendLimiter {
    pub(crate) fn new(limit: SendLimit) -> Self {
        Self {
            limit,
            ..Self::default()
        }
    }

    fn now(&self) -> Instant {
        #[cfg(test)]
        return self.test.lock().unwrap_or_else(|e| e.into_inner()).now;
        #[cfg(not(test))]
        Instant::now()
    }

    #[cfg(test)]
    pub(crate) fn advance(&self, by: Duration) {
        self.test.lock().unwrap().now += by;
    }

    #[cfg(test)]
    pub(crate) fn enforce(&self) -> &Self {
        self.test.lock().unwrap().enforced = true;
        self
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        // The state stays consistent at every await-free step; a panic elsewhere
        // must not disable sending.
        lock_ignoring_poison(&self.inner)
    }

    /// Claims `key` or joins the request already in flight with it. Charges nothing.
    pub(crate) fn begin(&self, key: Key, intent: Intent) -> Result<Begin, Refusal> {
        let now = self.now();
        let mut inner = self.lock();
        let marker = match inner.pending.get(&key) {
            Some(Pending::InFlight(sender, leader)) => {
                if sender.receiver_count() >= MAX_WAITERS {
                    return Err(Refusal::Saturated);
                }
                return Ok(Begin::Wait(sender.subscribe(), *leader == intent));
            }
            Some(Pending::Unknown(until, of)) => {
                Some((*until, *of)).filter(|(until, _)| *until > now)
            }
            None => None,
        };
        if !inner.pending.contains_key(&key) && inner.pending.len() >= MAX_PENDING {
            inner.pending.retain(
                |_, pending| !matches!(pending, Pending::Unknown(until, _) if *until <= now),
            );
            if inner.pending.len() >= MAX_PENDING {
                return Err(Refusal::Saturated);
            }
        }
        inner.pending.insert(
            key,
            Pending::InFlight(watch::channel(Settled::InFlight).0, intent),
        );
        Ok(Begin::Leader(Lead {
            limiter: self.clone(),
            key,
            intent,
            marker,
            charged: false,
            executing: false,
            settled: false,
        }))
    }

    pub(super) fn charge(&self, sender: Sender) -> Result<(), Refusal> {
        #[cfg(test)]
        if !self.test.lock().unwrap().enforced {
            return Ok(());
        }
        self.lock().buckets.charge(
            sender,
            self.now(),
            self.limit.burst,
            self.limit.refill_per_second,
        )
    }

    /// Replaces the key's in-flight entry and wakes its waiters with `settled`.
    fn finish(&self, key: Key, next: Option<Pending>, settled: Settled) {
        let mut inner = self.lock();
        let previous = match next {
            Some(next) => inner.pending.insert(key, next),
            None => inner.pending.remove(&key),
        };
        if let Some(Pending::InFlight(sender, _)) = previous {
            sender.send_replace(settled);
        }
    }

    #[cfg(test)]
    pub(crate) fn pending(&self) -> usize {
        self.lock().pending.len()
    }

    #[cfg(test)]
    pub(crate) fn waiters(&self, key: Key) -> usize {
        match self.lock().pending.get(&key) {
            Some(Pending::InFlight(sender, _)) => sender.receiver_count(),
            _ => 0,
        }
    }

    #[cfg(test)]
    pub(crate) fn buckets(&self) -> usize {
        self.lock().buckets.len()
    }

    #[cfg(test)]
    pub(crate) fn remaining(&self, sender: Sender) -> u64 {
        self.lock().buckets.remaining(
            sender,
            self.now(),
            self.limit.burst,
            self.limit.refill_per_second,
        )
    }
}

/// The request that executes a send for its key.
pub(crate) struct Lead {
    limiter: SendLimiter,
    key: Key,
    intent: Intent,
    /// The unknown-COMMIT marker this request found, if any. It is free only for
    /// the same intent; another intent pays and leaves the marker in place.
    marker: Option<(Instant, Intent)>,
    charged: bool,
    executing: bool,
    settled: bool,
}

impl Lead {
    fn free(&self) -> bool {
        self.marker.is_some_and(|(_, of)| of == self.intent)
    }

    /// The found marker, if unexpired, unless this request consumed it.
    fn kept_marker(&self) -> Option<Pending> {
        let now = self.limiter.now();
        self.marker
            .filter(|(until, of)| *until > now && (*of != self.intent || !self.executing))
            .map(|(until, of)| Pending::Unknown(until, of))
    }

    /// Charges one token unless this is the free retry of an unknown COMMIT.
    pub(crate) fn charge(&mut self) -> Result<(), Refusal> {
        if self.free() || self.charged {
            return Ok(());
        }
        self.limiter.charge((self.key.0, self.key.1))?;
        self.charged = true;
        Ok(())
    }

    pub(crate) fn executing(&mut self) {
        self.executing = true;
    }

    /// Refused after the limiter, before persistence started: nothing ran, so an
    /// unexpired free retry stays available.
    pub(crate) fn refuse(mut self, failure: super::MessageError) {
        self.settled = true;
        let next = self.kept_marker();
        self.limiter
            .finish(self.key, next, Settled::Refused(Arc::new(failure)));
    }

    /// After persistence. `unknown`: the COMMIT may have happened; only a charged
    /// execution earns a free retry, so free retries cannot chain.
    pub(crate) fn settle(mut self, unknown: bool, failure: Option<super::MessageError>) {
        self.settled = true;
        self.executing = true;
        let next = (unknown && self.charged)
            .then(|| Pending::Unknown(self.limiter.now() + UNKNOWN_TTL, self.intent))
            .or_else(|| self.kept_marker());
        self.limiter
            .finish(self.key, next, Settled::Executed(failure.map(Arc::new)));
    }
}

impl Drop for Lead {
    fn drop(&mut self) {
        if self.settled {
            return;
        }
        if self.executing {
            // Dropped mid-persistence (task cancelled): the outcome is unknown.
            let next = self
                .charged
                .then(|| Pending::Unknown(self.limiter.now() + UNKNOWN_TTL, self.intent))
                .or_else(|| self.kept_marker());
            let failure = super::MessageError::from(crate::database::InternalError::Unavailable);
            self.limiter
                .finish(self.key, next, Settled::Executed(Some(Arc::new(failure))));
            return;
        }
        // Nothing ran: an unexpired free retry stays available.
        let next = self.kept_marker();
        let settled = if self.charged {
            // Paid but never executed: identical waiters must not pay again.
            let failure = super::MessageError::from(crate::database::InternalError::Unavailable);
            Settled::Refused(Arc::new(failure))
        } else {
            Settled::Released
        };
        self.limiter.finish(self.key, next, settled);
    }
}

#[cfg(test)]
use crate::test_support::{Gate, Gates};

/// Test hook: holds the leader of `key` after its charge, before admission.
#[cfg(test)]
static CHARGE_GATES: Gates<Uuid> = Gates::new();

#[cfg(test)]
pub(crate) fn pause_after_charge(key: Uuid) -> Arc<Gate> {
    CHARGE_GATES.register(key)
}

#[cfg(test)]
pub(crate) async fn charged(key: Uuid) {
    CHARGE_GATES.pause(key).await;
}

#[cfg(test)]
mod tests;
