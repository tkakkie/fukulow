use std::time::{Duration, Instant};

const MICROS_PER_SECOND: i64 = 1_000_000;
const WINDOW_US: i64 = 15 * 60 * MICROS_PER_SECOND;
const BLOCK_LIFE_US: i64 = 5 * 60 * MICROS_PER_SECOND;

#[derive(Clone, Copy)]
pub enum Counter {
    Storage,
    ClassA,
    ClassB,
}

impl Counter {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Storage => "storage",
            Self::ClassA => "class_a",
            Self::ClassB => "class_b",
        }
    }
}

#[derive(Clone, Copy)]
pub struct Limits {
    cap: i64,
    burst_microtokens: i64,
    refill_per_second: i64,
}

impl Limits {
    /// The cap, burst and refill rate use bytes or operations for this counter.
    pub fn new(cap: i64, burst: i64, refill_per_second: i64) -> Option<Self> {
        let burst_microtokens = burst.checked_mul(MICROS_PER_SECOND)?;
        (cap > 0 && burst_microtokens > 0 && refill_per_second >= 0).then_some(Self {
            cap,
            burst_microtokens,
            refill_per_second,
        })
    }
}

/// A confirmed reservation for one process. Unused units remain spent.
pub struct ReservationBlock {
    pub counter: Counter,
    pub units: i64,
    pub expires_at: Instant,
}

#[derive(sqlx::FromRow)]
pub(super) struct Clock {
    pub now_us: i64,
    pub month: i64,
    pub month_start_us: i64,
    pub next_start_us: i64,
}

#[derive(Clone, Copy, sqlx::FromRow)]
pub(super) struct Usage {
    pub usage_month: Option<i64>,
    pub previous_spent: i64,
    pub spent: i64,
    pub next_spent: i64,
    pub bucket_microtokens: Option<i64>,
    pub bucket_stamp_us: Option<i64>,
    pub resync_required: bool,
}

impl Usage {
    pub(super) fn reserve(
        mut self,
        clock: Clock,
        counter: Counter,
        units: i64,
        limits: Limits,
    ) -> Option<(Self, Duration)> {
        if self.resync_required || units <= 0 {
            return None;
        }
        let cost = units.checked_mul(MICROS_PER_SECOND)?;
        let stamp = self.bucket_stamp_us.unwrap_or(clock.now_us);
        let elapsed = (i128::from(clock.now_us) - i128::from(stamp)).max(0);
        let tokens = i128::from(self.bucket_microtokens.unwrap_or(limits.burst_microtokens));
        let available = tokens
            .saturating_add(elapsed.saturating_mul(i128::from(limits.refill_per_second)))
            .min(i128::from(limits.burst_microtokens));
        let remaining = i64::try_from(available - i128::from(cost)).ok()?;
        if remaining < 0 {
            return None;
        }

        let until_window = clock.next_start_us - WINDOW_US - clock.now_us;
        let in_previous_overlap = clock.now_us < clock.month_start_us + WINDOW_US;
        let in_next_overlap = until_window <= 0;
        if !matches!(counter, Counter::Storage) {
            self.roll_month(clock.month)?;
            if in_previous_overlap {
                self.previous_spent = charge(self.previous_spent, units, limits.cap)?;
            }
            if in_next_overlap {
                self.next_spent = charge(self.next_spent, units, limits.cap)?;
            }
        }
        self.spent = charge(self.spent, units, limits.cap)?;
        self.bucket_microtokens = Some(remaining);
        // A backward adjustment earns no tokens and must not earn the same time again.
        self.bucket_stamp_us = Some(stamp.max(clock.now_us));

        let lifetime = if in_previous_overlap || in_next_overlap {
            BLOCK_LIFE_US
        } else {
            BLOCK_LIFE_US.min(until_window)
        };
        Some((self, Duration::from_micros(lifetime as u64)))
    }

    fn roll_month(&mut self, month: i64) -> Option<()> {
        match self.usage_month {
            Some(current) if month < current => return None,
            Some(current) if month == current => return Some(()),
            Some(current) if month == current + 1 => {
                self.previous_spent = self.spent;
                self.spent = self.next_spent;
            }
            _ => {
                self.previous_spent = 0;
                self.spent = 0;
            }
        }
        self.usage_month = Some(month);
        self.next_spent = 0;
        Some(())
    }
}

fn charge(spent: i64, units: i64, cap: i64) -> Option<i64> {
    spent.checked_add(units).filter(|&total| total <= cap)
}

#[cfg(test)]
mod tests;
