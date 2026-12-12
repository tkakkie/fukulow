//! All application pool entry points route here, including formerly implicit
//! executors. Owner commands and SQLx's initial connect are deliberately separate.
use sqlx::PgPool;

mod checkout;
mod peaks;
mod request_timing;
pub(crate) use checkout::Checkout;
use checkout::StatsHandle;
use peaks::Peaks;
pub(crate) use request_timing::{enable_checkout_timing, measure_checkouts};
use std::{
    sync::{
        LazyLock,
        atomic::{AtomicBool, AtomicU64, Ordering::Relaxed},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const INTERVAL: Duration = Duration::from_secs(1);
// Each array maps to 12 fields in the pool_stats event.
const WAIT_US: &[u64; 12] = &[
    100,
    500,
    1_000,
    5_000,
    10_000,
    25_000,
    50_000,
    100_000,
    500_000,
    1_000_000,
    5_000_000,
    u64::MAX,
];
const ACTIVE: &[u64; 12] = &[0, 1, 2, 4, 8, 16, 24, 32, 48, 64, 100, u64::MAX];
static STATS: LazyLock<[Stats; 3]> = LazyLock::new(|| std::array::from_fn(|_| Stats::new()));

#[derive(Clone, Copy)]
pub(crate) enum PoolKind {
    General,
    SendPreflight,
    SendAdmitted,
}

impl PoolKind {
    fn label(self) -> &'static str {
        match self {
            Self::General => "general",
            Self::SendPreflight => "send_preflight",
            Self::SendAdmitted => "send_admitted",
        }
    }
}

pub(crate) async fn acquire(pool: &PgPool) -> Result<Checkout, sqlx::Error> {
    acquire_from(pool, PoolKind::General).await
}

pub(crate) async fn acquire_from(pool: &PgPool, kind: PoolKind) -> Result<Checkout, sqlx::Error> {
    #[cfg(test)]
    if let Ok(stats) = TEST_STATS.try_with(std::sync::Arc::clone) {
        return acquire_with(StatsHandle::Test(stats[kind as usize].clone()), pool).await;
    }
    acquire_with(StatsHandle::Process(kind), pool).await
}

async fn acquire_with(stats: StatsHandle, pool: &PgPool) -> Result<Checkout, sqlx::Error> {
    let mut in_flight = stats.enter();
    let mut wait = stats.wait();
    let result = pool.acquire().await;
    let request_id = request_timing::record_wait(|| wait.start.elapsed(), result.is_ok());
    wait.complete(result.as_ref().err());
    let connection = result?;
    drop(wait);
    let armed = in_flight.convert();
    drop(in_flight);
    Ok(Checkout::new(stats, armed, connection, request_id))
}

struct Histogram(Box<[AtomicU64]>);
impl Histogram {
    fn new(edges: &[u64]) -> Self {
        Self(edges.iter().map(|_| AtomicU64::new(0)).collect())
    }
    fn record(&self, edges: &[u64], value: u64) {
        let bucket = edges.partition_point(|edge| *edge < value);
        self.0[bucket].fetch_add(1, Relaxed);
    }
    fn cumulative(&self) -> Vec<u64> {
        let mut sum = 0;
        self.0
            .iter()
            .map(|count| {
                sum += count.load(Relaxed);
                sum
            })
            .collect()
    }
}

struct Stats {
    wait: Histogram,
    occupancy: Histogram,
    success: AtomicU64,
    timeout: AtomicU64,
    closed: AtomicU64,
    io: AtomicU64,
    database: AtomicU64,
    other: AtomicU64,
    cancelled: AtomicU64,
    waiting: AtomicU64,
    peaks: Peaks,
    reporting: AtomicBool,
}
impl Stats {
    fn new() -> Self {
        Self {
            wait: Histogram::new(WAIT_US),
            occupancy: Histogram::new(ACTIVE),
            success: AtomicU64::new(0),
            timeout: AtomicU64::new(0),
            closed: AtomicU64::new(0),
            io: AtomicU64::new(0),
            database: AtomicU64::new(0),
            other: AtomicU64::new(0),
            cancelled: AtomicU64::new(0),
            waiting: AtomicU64::new(0),
            peaks: Peaks::default(),
            reporting: AtomicBool::new(false),
        }
    }
    fn enter(&self) -> InFlight<'_> {
        InFlight {
            peaks: &self.peaks,
            armed: self.peaks.enter(),
        }
    }

    fn wait(&self) -> Wait<'_> {
        self.waiting.fetch_add(1, Relaxed);
        Wait {
            stats: self,
            start: Instant::now(),
            completed: false,
        }
    }
    fn sample(&self, pool: &PgPool) -> (u64, u64) {
        // SQLx exposes these independently; returning connections and maintenance
        // may race the reads. Saturation avoids underflow without acquiring a lock.
        let size = u64::from(pool.size());
        let idle = (pool.num_idle() as u64).min(size);
        let active = size - idle;
        self.occupancy.record(ACTIVE, active);
        (active, idle)
    }
    fn report(
        &self,
        pool: &PgPool,
        kind: PoolKind,
        sequence: u64,
        elapsed: Duration,
        snapshot: impl FnOnce() -> String,
    ) {
        let sample_started_unix_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|elapsed| u64::try_from(elapsed.as_millis()).ok())
            .unwrap_or(0);
        let peaks = self.peaks.cut();
        let bins = snapshot();
        let (active, idle) = self.sample(pool);
        let w = self.wait.cumulative();
        let o = self.occupancy.cumulative();
        // A root span prevents request context from being attached to aggregate logs.
        let span = tracing::info_span!(target: "fukulow", parent: None, "aggregates");
        let _entered = span.enter();
        tracing::info!(target: "fukulow", parent: None,
            event = "pool_stats", version = 3, pool = kind.label(), coverage = "application_after_connect",
            uncovered_paths = "startup_connect,migration_commands", interval_ms = 1000,
            sample_sequence = sequence, sample_elapsed_ms = elapsed.as_millis() as u64,
            in_use = active, idle, waiting = self.waiting.load(Relaxed),
            checkout_in_use = peaks.checkout(), checkout_in_use_peak = peaks.checkout_peak(),
            acquire_in_flight_peak = peaks.waiting_peak(), peak_counts_valid = peaks.valid(),
            sample_started_unix_ms, watermark_bins_json = bins.as_str(),
            acquire_success = self.success.load(Relaxed), acquire_timeout = self.timeout.load(Relaxed),
            acquire_closed = self.closed.load(Relaxed), acquire_io = self.io.load(Relaxed),
            acquire_database = self.database.load(Relaxed), acquire_other = self.other.load(Relaxed),
            acquire_cancelled = self.cancelled.load(Relaxed),
            wait_le_100_us = w[0], wait_le_500_us = w[1], wait_le_1000_us = w[2],
            wait_le_5000_us = w[3], wait_le_10000_us = w[4], wait_le_25000_us = w[5],
            wait_le_50000_us = w[6], wait_le_100000_us = w[7], wait_le_500000_us = w[8],
            wait_le_1000000_us = w[9], wait_le_5000000_us = w[10], wait_count = w[11],
            occupancy_le_0 = o[0], occupancy_le_1 = o[1], occupancy_le_2 = o[2],
            occupancy_le_4 = o[3], occupancy_le_8 = o[4], occupancy_le_16 = o[5],
            occupancy_le_24 = o[6], occupancy_le_32 = o[7], occupancy_le_48 = o[8],
            occupancy_le_64 = o[9], occupancy_le_100 = o[10], occupancy_count = o[11]);
    }
}

struct Wait<'a> {
    stats: &'a Stats,
    start: Instant,
    completed: bool,
}
impl Wait<'_> {
    fn complete(&mut self, error: Option<&sqlx::Error>) {
        let counter = match error {
            None => &self.stats.success,
            Some(sqlx::Error::PoolTimedOut) => &self.stats.timeout,
            Some(sqlx::Error::PoolClosed) => &self.stats.closed,
            Some(sqlx::Error::Io(_)) => &self.stats.io,
            Some(sqlx::Error::Database(_)) => &self.stats.database,
            Some(_) => &self.stats.other,
        };
        counter.fetch_add(1, Relaxed);
        self.completed = true;
    }
}

struct InFlight<'a> {
    peaks: &'a Peaks,
    armed: bool,
}

impl InFlight<'_> {
    fn convert(&mut self) -> bool {
        std::mem::take(&mut self.armed) && self.peaks.convert()
    }
}

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.peaks.leave_wait();
        }
    }
}

impl Drop for Wait<'_> {
    fn drop(&mut self) {
        let elapsed = self.start.elapsed();
        self.stats.wait.record(WAIT_US, wait_us(elapsed));
        if !self.completed {
            request_timing::record_wait(|| elapsed, false);
            self.stats.cancelled.fetch_add(1, Relaxed);
        }
        self.stats.waiting.fetch_sub(1, Relaxed);
    }
}

pub async fn report_app_pools_periodically(pools: super::AppPools, snapshot: impl Fn() -> String) {
    #[cfg(test)]
    if let Ok(stats) = TEST_STATS.try_with(std::sync::Arc::clone) {
        return report_split(
            &pools,
            stats.each_ref().map(|stats| stats.as_ref()),
            snapshot,
        )
        .await;
    }
    report_split(&pools, STATS.each_ref(), snapshot).await;
}

async fn report_split(pools: &super::AppPools, stats: [&Stats; 3], snapshot: impl Fn() -> String) {
    let [(general, pg), (preflight, pp), (admitted, pa)] = pools.labelled();
    tokio::join!(
        report(stats[general as usize], pg, general, snapshot),
        report(stats[preflight as usize], pp, preflight, || "[]".into()),
        report(stats[admitted as usize], pa, admitted, || "[]".into()),
    );
}

#[cfg(test)]
pub(crate) async fn report_pool_periodically(pool: PgPool, snapshot: impl Fn() -> String) {
    let kind = PoolKind::General;
    if let Ok(stats) = TEST_STATS.try_with(std::sync::Arc::clone) {
        return report(&stats[kind as usize], &pool, kind, snapshot).await;
    }
    report(&STATS[kind as usize], &pool, kind, snapshot).await;
}

async fn report(stats: &Stats, pool: &PgPool, kind: PoolKind, snapshot: impl Fn() -> String) {
    if stats.reporting.swap(true, Relaxed) {
        return;
    }
    let mut last = tokio::time::Instant::now();
    let mut ticks = tokio::time::interval_at(last + INTERVAL, INTERVAL);
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut sequence = 0;
    loop {
        ticks.tick().await;
        let now = tokio::time::Instant::now();
        sequence += 1;
        stats.report(pool, kind, sequence, now - last, &snapshot);
        last = now;
    }
}

fn wait_us(elapsed: Duration) -> u64 {
    (elapsed.as_nanos().saturating_add(999) / 1000).min(u128::from(u64::MAX)) as u64
}

#[cfg(test)]
tokio::task_local! {
    static TEST_STATS: std::sync::Arc<[std::sync::Arc<Stats>; 3]>;
}

#[cfg(test)]
mod tests;

#[cfg(test)]
pub(crate) async fn test_acquisitions<T>(body: impl std::future::Future<Output = T>) -> (T, u64) {
    let (result, successes) = test_acquisitions_by_pool(body).await;
    (result, successes.into_iter().sum())
}

#[cfg(test)]
pub(crate) async fn test_acquisitions_by_pool<T>(
    body: impl std::future::Future<Output = T>,
) -> (T, [u64; 3]) {
    let stats = std::sync::Arc::new(std::array::from_fn(|_| std::sync::Arc::new(Stats::new())));
    let result = TEST_STATS.scope(stats.clone(), body).await;
    let successes = std::array::from_fn(|index| {
        let stats = &stats[index];
        assert_eq!(stats.waiting.load(Relaxed), 0);
        assert_eq!(stats.peaks.current().checkout(), 0);
        stats.success.load(Relaxed)
    });
    (result, successes)
}

// Capture before spawning: Tokio task-local values are not inherited by child tasks.
#[cfg(test)]
pub(crate) fn test_inherit_acquisitions<T>(
    body: impl std::future::Future<Output = T>,
) -> impl std::future::Future<Output = T> {
    let stats = TEST_STATS.try_with(std::sync::Arc::clone).ok();
    async move {
        match stats {
            Some(stats) => TEST_STATS.scope(stats, body).await,
            None => body.await,
        }
    }
}

#[cfg(test)]
pub(crate) fn test_checkout_peak() -> u64 {
    TEST_STATS.with(|stats| {
        stats[PoolKind::General as usize]
            .peaks
            .current()
            .checkout_peak()
    })
}

#[cfg(test)]
pub(crate) fn test_pool_row(pool: &PgPool, max: bool, snapshot: impl FnOnce() -> String) {
    let stats = Stats::new();
    let (seq, elapsed) = if max {
        stats.peaks.force_maximum_row();
        for counter in [
            &stats.waiting,
            &stats.success,
            &stats.timeout,
            &stats.closed,
            &stats.io,
            &stats.database,
            &stats.other,
            &stats.cancelled,
            &stats.wait.0[0],
        ] {
            counter.store(u64::MAX, Relaxed);
        }
        // Sampling increments bucket zero for the empty lazy pool.
        stats.occupancy.0[0].store(u64::MAX - 1, Relaxed);
        (u64::MAX, Duration::from_millis(u64::MAX))
    } else {
        stats.success.store(4098, Relaxed);
        stats.wait.0[0].store(4098, Relaxed);
        stats.occupancy.0[0].store(108, Relaxed);
        (109, INTERVAL)
    };
    stats.report(pool, PoolKind::General, seq, elapsed, snapshot);
}

#[cfg(feature = "internal-bench")]
pub struct PoolBenchmark(Stats);

#[cfg(feature = "internal-bench")]
impl PoolBenchmark {
    pub fn new() -> Self {
        Self(Stats::new())
    }

    #[inline]
    pub fn cycle(&self, measured: bool, outcome: usize) {
        let mut in_flight = measured.then(|| self.0.enter());
        let mut wait = self.0.wait();
        std::hint::black_box(outcome);
        match outcome {
            0 | 1 => wait.complete(None),
            2 => wait.complete(Some(&sqlx::Error::PoolTimedOut)),
            _ => {}
        }
        drop(wait);
        if outcome < 2 && in_flight.as_mut().is_some_and(InFlight::convert) {
            self.0.peaks.leave_checkout();
        }
    }

    #[inline]
    pub fn count_retries(&self) -> u64 {
        let mut retries = 0;
        if self.0.peaks.enter_with(|| retries += 1) && self.0.peaks.convert_with(|| retries += 1) {
            self.0.peaks.leave_checkout();
        }
        retries
    }

    pub fn cut(&self) {
        std::hint::black_box(self.0.peaks.cut());
    }

    pub fn report(&self, pool: &PgPool, sequence: u64, snapshot: impl FnOnce() -> String) {
        self.0
            .report(pool, PoolKind::General, sequence, INTERVAL, snapshot);
    }
}

#[cfg(feature = "internal-bench")]
impl Default for PoolBenchmark {
    fn default() -> Self {
        Self::new()
    }
}
