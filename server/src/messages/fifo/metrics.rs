//! Sample FIFO depth, latency and turns in bounded one-second windows.

use std::{collections::HashMap, time::Duration};

use super::{GROUP_CAP, Key, Kind};
use crate::messages::admission::GLOBAL_QUEUE_CAP;

const BUCKETS_US: [u64; 8] = [
    100, 1_000, 5_000, 10_000, 50_000, 100_000, 1_000_000, 10_000_000,
];
const TURN_BUCKETS: [u64; 4] = [1, 4, 16, 64];

#[derive(Default)]
struct Histogram {
    buckets: [u64; BUCKETS_US.len() + 1],
    sum_us: u64,
}

impl Histogram {
    fn record(&mut self, elapsed: Duration) {
        let micros = u64::try_from(elapsed.as_nanos().div_ceil(1_000)).unwrap_or(u64::MAX);
        let bucket = BUCKETS_US.partition_point(|edge| *edge < micros);
        self.buckets[bucket] = self.buckets[bucket].saturating_add(1);
        self.sum_us = self.sum_us.saturating_add(micros);
    }

    fn emit(&self, sequence: u64, kind: &'static str) {
        let mut sum = 0_u64;
        let b = self.buckets.map(|count| {
            sum = sum.saturating_add(count);
            sum
        });
        tracing::info!(target: "fukulow", parent: None, event = "send_fifo_latency", version = 1,
            sample_sequence = sequence, kind, sum_us = self.sum_us,
            le_100_us = b[0], le_1000_us = b[1], le_5000_us = b[2], le_10000_us = b[3],
            le_50000_us = b[4], le_100000_us = b[5], le_1000000_us = b[6], le_10000000_us = b[7],
            count = b[8],
        );
    }
}

#[derive(Default)]
pub(super) struct Sample {
    depth_peak: usize,
    wait: Histogram,
    hold: Histogram,
    group_hold: Histogram,
    move_hold: Histogram,
    idle: Histogram,
    yield_counts: [u64; GROUP_CAP + 1],
    fallback_fresh: u64,
    turns: HashMap<Key, u64>,
    other_turns: u64,
}

impl Sample {
    pub(super) fn observe_depth(&mut self, depth: usize) {
        self.depth_peak = self.depth_peak.max(depth);
    }

    pub(super) fn record_wait(&mut self, elapsed: Duration) {
        self.wait.record(elapsed);
    }

    pub(super) fn record_hold(&mut self, elapsed: Duration, kind: Kind) {
        match kind {
            Kind::Group => self.group_hold.record(elapsed),
            Kind::Move => self.move_hold.record(elapsed),
            Kind::Singleton => self.hold.record(elapsed),
        }
    }

    pub(super) fn record_idle(&mut self, elapsed: Duration) {
        self.idle.record(elapsed);
    }

    pub(super) fn record_group(&mut self, fresh: usize) {
        if let Some(count) = self.yield_counts.get_mut(fresh) {
            *count = count.saturating_add(1);
        }
    }

    pub(super) fn record_fallback_commit(&mut self) {
        self.fallback_fresh = self.fallback_fresh.saturating_add(1);
    }

    pub(super) fn record_turn(&mut self, key: Key) {
        let space = self.turns.len() < GLOBAL_QUEUE_CAP;
        match self.turns.entry(key) {
            std::collections::hash_map::Entry::Occupied(mut entry) => {
                *entry.get_mut() = entry.get().saturating_add(1);
            }
            std::collections::hash_map::Entry::Vacant(entry) if space => {
                entry.insert(1);
            }
            _ => self.other_turns = self.other_turns.saturating_add(1),
        }
    }

    pub(super) fn emit(&self, sequence: u64, depth: usize, elapsed: Duration) {
        // Channel counts and the maximum cover tracked Channels. Excess turns
        // still contribute to the total and are visible in other_turns.
        let mut turns_total = self.other_turns;
        let mut turns_max_channel = 0;
        let mut channels = [0_u64; TURN_BUCKETS.len() + 1];
        for &turns in self.turns.values() {
            turns_total = turns_total.saturating_add(turns);
            turns_max_channel = turns_max_channel.max(turns);
            let bucket = TURN_BUCKETS.partition_point(|edge| *edge < turns);
            channels[bucket] = channels[bucket].saturating_add(1);
        }
        let span = tracing::info_span!(target: "fukulow", parent: None, "aggregates");
        let _entered = span.enter();
        tracing::info!(target: "fukulow", parent: None, event = "send_fifo_depth", version = 1,
            sample_sequence = sequence, sample_elapsed_ms = u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX),
            depth, depth_peak = self.depth_peak,
            active_channels = self.turns.len(), turns_total, turns_max_channel, other_turns = self.other_turns,
            channels_1_turn = channels[0], channels_2_to_4_turns = channels[1], channels_5_to_16_turns = channels[2],
            channels_17_to_64_turns = channels[3], channels_over_64_turns = channels[4],
        );
        let y = self.yield_counts;
        tracing::info!(target: "fukulow", parent: None, event = "send_fifo_yield", version = 1,
            sample_sequence = sequence, fresh_0 = y[0], fresh_1 = y[1], fresh_2 = y[2],
            fresh_3 = y[3], fresh_4 = y[4], fresh_5 = y[5], fresh_6 = y[6],
            fresh_7 = y[7], fresh_8 = y[8], fallback_fresh = self.fallback_fresh,
        );
        self.wait.emit(sequence, "wait");
        self.hold.emit(sequence, "hold");
        self.group_hold.emit(sequence, "group_hold");
        self.move_hold.emit(sequence, "move_hold");
        self.idle.emit(sequence, "idle");
    }
}

#[cfg(test)]
mod tests;
