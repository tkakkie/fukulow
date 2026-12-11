//! Sample FIFO depth, latency and turns in bounded one-second windows.

use std::{collections::HashMap, time::Duration};

use super::Key;
use crate::messages::admission::GLOBAL_QUEUE_CAP;

const BUCKETS_US: [u64; 8] = [
    100, 1_000, 5_000, 10_000, 50_000, 100_000, 1_000_000, 10_000_000,
];

#[derive(Default)]
struct Histogram {
    buckets: [u64; BUCKETS_US.len() + 1],
    sum_us: u64,
}

impl Histogram {
    fn record(&mut self, elapsed: Duration) {
        let micros = elapsed.as_nanos().div_ceil(1_000) as u64;
        let bucket = BUCKETS_US.partition_point(|edge| *edge < micros);
        self.buckets[bucket] += 1;
        self.sum_us += micros;
    }

    fn emit(&self, sequence: u64, kind: &'static str) {
        let mut sum = 0;
        let b = self.buckets.map(|count| {
            sum += count;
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

    pub(super) fn record_hold(&mut self, elapsed: Duration) {
        self.hold.record(elapsed);
    }

    pub(super) fn record_turn(&mut self, key: Key) {
        let space = self.turns.len() < GLOBAL_QUEUE_CAP;
        match self.turns.entry(key) {
            std::collections::hash_map::Entry::Occupied(mut entry) => *entry.get_mut() += 1,
            std::collections::hash_map::Entry::Vacant(entry) if space => {
                entry.insert(1);
            }
            _ => self.other_turns += 1,
        }
    }

    pub(super) fn emit(&self, sequence: u64, depth: usize, elapsed: Duration) {
        tracing::info!(target: "fukulow", parent: None, event = "send_fifo_depth", version = 1,
            sample_sequence = sequence, sample_elapsed_ms = elapsed.as_millis() as u64,
            depth, depth_peak = self.depth_peak,
            other_turns = self.other_turns,
        );
        self.wait.emit(sequence, "wait");
        self.hold.emit(sequence, "hold");
        for ((organization, channel), turns) in &self.turns {
            tracing::info!(target: "fukulow", parent: None, event = "send_fifo_turns", version = 1,
                sample_sequence = sequence, organization = %organization, channel = %channel, turns,
            );
        }
    }
}
