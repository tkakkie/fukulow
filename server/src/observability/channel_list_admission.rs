//! Fixed-cardinality observations for Channel-list admission.
use std::time::Duration;
use tokio::time::{Instant, MissedTickBehavior, interval_at};

const INTERVAL: Duration = Duration::from_secs(1);
// Match the finite pool wait buckets; the last bucket counts every queue exit.
const WAIT_US: [u64; 11] = [
    100, 500, 1_000, 5_000, 10_000, 25_000, 50_000, 100_000, 500_000, 1_000_000, 5_000_000,
];

#[derive(Clone, Default)]
pub(crate) struct Stats {
    running_peak: usize,
    waiting_peak: usize,
    admitted_immediate: u64,
    pub(crate) admitted_after_wait: u64,
    pub(crate) cancelled_waiters: u64,
    pub(crate) granted_then_dropped: u64,
    pub(crate) expired: u64,
    wait: [u64; 12],
}

impl Stats {
    pub(crate) fn admit_immediately(&mut self, running: usize) {
        self.running_peak = self.running_peak.max(running);
        self.admitted_immediate += 1;
    }

    pub(crate) fn observe_waiting(&mut self, waiting: usize) {
        self.waiting_peak = self.waiting_peak.max(waiting);
    }

    pub(crate) fn record_wait(&mut self, elapsed: Duration) {
        let micros = elapsed.as_nanos().div_ceil(1_000);
        let bucket = WAIT_US.partition_point(|edge| u128::from(*edge) < micros);
        self.wait[bucket] += 1;
    }

    pub(crate) fn cut(&mut self, running: usize, waiting: usize) -> Self {
        let sample = self.clone();
        self.running_peak = running;
        self.waiting_peak = waiting;
        sample
    }

    fn emit(&self, sequence: u64, elapsed: Duration) {
        let mut sum = 0;
        let w = self.wait.map(|count| {
            sum += count;
            sum
        });
        let span = tracing::info_span!(target: super::TARGET, parent: None, "aggregates");
        let _entered = span.enter();
        tracing::info!(target: super::TARGET, parent: None,
            event = "channel_list_admission", version = 1, interval_ms = 1000,
            sample_sequence = sequence, sample_elapsed_ms = elapsed.as_millis() as u64,
            running_peak = self.running_peak, waiting_peak = self.waiting_peak,
            admitted_immediate = self.admitted_immediate, admitted_after_wait = self.admitted_after_wait,
            cancelled_waiters = self.cancelled_waiters, granted_then_dropped = self.granted_then_dropped,
            expired = self.expired,
            wait_le_100_us = w[0], wait_le_500_us = w[1], wait_le_1000_us = w[2],
            wait_le_5000_us = w[3], wait_le_10000_us = w[4], wait_le_25000_us = w[5],
            wait_le_50000_us = w[6], wait_le_100000_us = w[7], wait_le_500000_us = w[8],
            wait_le_1000000_us = w[9], wait_le_5000000_us = w[10], wait_count = w[11],
        );
    }
}

pub(crate) async fn report_periodically(mut sample: impl FnMut() -> Stats) {
    let mut last = Instant::now();
    let mut ticks = interval_at(last + INTERVAL, INTERVAL);
    ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut sequence = 0;
    loop {
        ticks.tick().await;
        let now = Instant::now();
        sequence += 1;
        sample().emit(sequence, now - last);
        last = now;
    }
}

#[cfg(test)]
mod tests;
