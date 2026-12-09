use std::sync::{Arc, Mutex};
use std::time::Instant;

#[cfg(test)]
use std::time::Duration;

use super::{
    Refusal, Sender,
    bucket::{Buckets, configured_value},
};
use crate::lock_ignoring_poison;

#[derive(Clone, Copy)]
pub struct ReactionLimit {
    burst: u64,
    refill: u64,
}

impl Default for ReactionLimit {
    fn default() -> Self {
        Self {
            burst: 20,
            refill: 2,
        }
    }
}

impl ReactionLimit {
    pub fn configured(burst: Option<&str>, refill: Option<&str>) -> Result<Self, String> {
        let default = Self::default();
        Ok(Self {
            burst: configured_value(burst, "FUKULOW_REACTION_BURST", default.burst)?,
            refill: configured_value(refill, "FUKULOW_REACTION_REFILL_PER_SECOND", default.refill)?,
        })
    }
}

#[derive(Clone)]
pub(in crate::messages) struct ReactionLimiter {
    buckets: Arc<Mutex<Buckets>>,
    limit: ReactionLimit,
    #[cfg(test)]
    now: Arc<Mutex<Instant>>,
}

impl ReactionLimiter {
    pub(in crate::messages) fn new(limit: ReactionLimit) -> Self {
        Self {
            buckets: Default::default(),
            limit,
            #[cfg(test)]
            now: Arc::new(Mutex::new(Instant::now())),
        }
    }

    pub(in crate::messages) fn charge(&self, member: Sender) -> Result<(), Refusal> {
        let mut buckets = lock_ignoring_poison(&self.buckets);
        #[cfg(test)]
        let now = *lock_ignoring_poison(&self.now);
        #[cfg(not(test))]
        let now = Instant::now();
        buckets.charge(member, now, self.limit.burst, self.limit.refill)
    }

    #[cfg(test)]
    pub(in crate::messages) fn advance(&self, by: Duration) {
        *lock_ignoring_poison(&self.now) += by;
    }
}
