use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use super::{Refusal, Sender};
use crate::lock_ignoring_poison;

const MAX_SETTING: u64 = 1_000_000;
const MILLIS_PER_TOKEN: u64 = 1_000;
pub(super) const MAX_BUCKETS: usize = 100_000;

pub(super) fn configured_value(
    value: Option<&str>,
    name: &str,
    default: u64,
) -> Result<u64, String> {
    match value {
        None => Ok(default),
        Some(value) => value
            .parse::<u64>()
            .ok()
            .filter(|value| (1..=MAX_SETTING).contains(value))
            .ok_or_else(|| format!("{name} must be an integer from 1 to {MAX_SETTING}")),
    }
}

struct Bucket {
    level: u64,
    at: Instant,
}

impl Bucket {
    fn refill(&mut self, now: Instant, capacity: u64, refill: u64) {
        let elapsed =
            u64::try_from(now.saturating_duration_since(self.at).as_millis()).unwrap_or(u64::MAX);
        self.level = self
            .level
            .saturating_add(elapsed.saturating_mul(refill))
            .min(capacity);
        if self.level == capacity {
            self.at = now;
        } else {
            self.at += Duration::from_millis(elapsed);
        }
    }
}

#[derive(Default)]
pub(super) struct Buckets(HashMap<Sender, Bucket>);

impl Buckets {
    pub(super) fn charge(
        &mut self,
        sender: Sender,
        now: Instant,
        burst: u64,
        refill: u64,
    ) -> Result<(), Refusal> {
        let capacity = burst * MILLIS_PER_TOKEN;
        if !self.0.contains_key(&sender) && self.0.len() >= MAX_BUCKETS {
            // Only a full bucket is equivalent to a fresh one.
            self.0.retain(|_, bucket| {
                bucket.refill(now, capacity, refill);
                bucket.level != capacity
            });
            if self.0.len() >= MAX_BUCKETS {
                return Err(Refusal::Saturated);
            }
        }
        let bucket = self.0.entry(sender).or_insert(Bucket {
            level: capacity,
            at: now,
        });
        bucket.refill(now, capacity, refill);
        if bucket.level < MILLIS_PER_TOKEN {
            let millis = (MILLIS_PER_TOKEN - bucket.level).div_ceil(refill);
            return Err(Refusal::Throttled(millis.div_ceil(1000).max(1)));
        }
        bucket.level -= MILLIS_PER_TOKEN;
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.0.len()
    }
}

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
