use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

use super::{Refusal, Sender};

const MAX_SETTING: u64 = 1_000_000;
const MILLIS_PER_TOKEN: u64 = 1_000;
pub(in crate::messages) const MAX_BUCKETS: usize = 100_000;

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

    #[cfg(test)]
    pub(super) fn remaining(&self, sender: Sender, now: Instant, burst: u64, refill: u64) -> u64 {
        let capacity = burst * MILLIS_PER_TOKEN;
        let Some(bucket) = self.0.get(&sender) else {
            return burst;
        };
        let mut balance = Bucket {
            level: bucket.level,
            at: bucket.at,
        };
        balance.refill(now, capacity, refill);
        balance.level / MILLIS_PER_TOKEN
    }
}
