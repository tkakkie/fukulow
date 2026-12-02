use std::{
    fmt::Write,
    sync::atomic::{AtomicU64, Ordering::Relaxed},
    time::Duration,
};
use tokio::time::Instant;

const EDGES_NS: [u32; 12] = [
    10_000,
    50_000,
    100_000,
    500_000,
    1_000_000,
    5_000_000,
    10_000_000,
    25_000_000,
    50_000_000,
    100_000_000,
    500_000_000,
    1_000_000_000,
];
const LAST_FINITE: Duration = Duration::from_secs(5);
const BUCKETS: usize = 14;
const BIN_COUNT: usize = 36 * BUCKETS;
static BINS: Bins = Bins::new();

#[derive(Clone, Copy)]
pub(crate) enum Caller {
    SubscriptionInitial,
    SubscriptionConfirmation,
    LiveRecovery,
    Projection,
}

#[derive(Clone, Copy)]
pub(crate) enum Scope {
    Channel,
    Global,
}

#[derive(Clone, Copy)]
pub(crate) enum Work {
    PoolAcquire,
    Sql,
}

#[derive(Clone, Copy)]
pub(crate) enum Outcome {
    Success,
    Failure,
}

struct Bins([AtomicU64; BIN_COUNT]);

impl Bins {
    const fn new() -> Self {
        Self([const { AtomicU64::new(0) }; BIN_COUNT])
    }

    fn snapshot(&self) -> String {
        let mut json = String::from("[");
        for (index, bin) in self.0.iter().enumerate() {
            let count = bin.load(Relaxed);
            if count != 0 {
                if json.len() > 1 {
                    json.push(',');
                }
                let _ = write!(json, "{index},{count}");
            }
        }
        json.push(']');
        json
    }
}

#[inline]
fn bucket(duration: Duration) -> usize {
    if duration <= Duration::from_micros(10) {
        return 0;
    }
    if duration > LAST_FINITE {
        return BUCKETS - 1;
    }
    // The last finite edge is above u32::MAX nanoseconds.
    let ns = duration.as_nanos();
    if ns > u128::from(EDGES_NS[11]) {
        return BUCKETS - 2;
    }
    1 + EDGES_NS[1..12].partition_point(|edge| *edge < ns as u32)
}

pub(crate) struct Timer {
    #[cfg(test)]
    fixture: Option<std::sync::Arc<Bins>>,
    bins: &'static Bins,
    offset: usize,
    started: Instant,
    armed: bool,
}

impl Timer {
    #[inline]
    fn new(bins: &'static Bins, offset: usize, started: Instant) -> Self {
        Self {
            #[cfg(test)]
            fixture: TEST_BINS.try_with(std::sync::Arc::clone).ok(),
            bins,
            offset,
            started,
            armed: true,
        }
    }

    pub(crate) fn admission(caller: Caller, scope: Scope) -> Self {
        Self::new(
            &BINS,
            (caller as usize * 2 + scope as usize) * 3 * BUCKETS,
            Instant::now(),
        )
    }

    pub(crate) fn work(caller: Caller, work: Work, started: Instant) -> Option<Self> {
        let caller = match caller {
            Caller::SubscriptionInitial => 0,
            Caller::SubscriptionConfirmation => 1,
            Caller::LiveRecovery | Caller::Projection => return None,
        };
        Some(Self::new(
            &BINS,
            (24 + (caller * 2 + work as usize) * 3) * BUCKETS,
            started,
        ))
    }

    #[inline]
    fn record(&self, outcome: usize, finished: Instant) {
        let bins = self.bins;
        #[cfg(test)]
        let bins = self.fixture.as_deref().unwrap_or(bins);
        let offset = self.offset + outcome * BUCKETS;
        bins.0[offset + bucket(finished - self.started)].fetch_add(1, Relaxed);
    }

    #[inline]
    pub(crate) fn finish(self, outcome: Outcome) {
        self.finish_at(outcome, Instant::now());
    }

    #[inline]
    pub(crate) fn finish_at(mut self, outcome: Outcome, finished: Instant) {
        self.record(outcome as usize, finished);
        self.armed = false;
    }

    pub(crate) fn disarm(mut self) {
        self.armed = false;
    }
}

impl Drop for Timer {
    fn drop(&mut self) {
        if self.armed {
            self.record(2, Instant::now());
        }
    }
}

pub fn snapshot() -> String {
    BINS.snapshot()
}

#[cfg(test)]
tokio::task_local! {
    static TEST_BINS: std::sync::Arc<Bins>;
}

#[cfg(test)]
#[derive(Clone)]
pub(crate) struct TimingFixture(std::sync::Arc<Bins>);

#[cfg(test)]
impl TimingFixture {
    pub(crate) fn new() -> Self {
        Self(std::sync::Arc::new(Bins::new()))
    }

    pub(crate) async fn scope<T>(&self, body: impl Future<Output = T>) -> T {
        TEST_BINS.scope(self.0.clone(), body).await
    }

    pub(crate) fn counts(&self) -> Vec<u64> {
        self.0
            .as_ref()
            .0
            .as_chunks::<BUCKETS>()
            .0
            .iter()
            .map(|series| series.iter().map(|bin| bin.load(Relaxed)).sum())
            .collect()
    }
}

#[cfg(test)]
pub(crate) fn volume_fixture(max: bool) -> String {
    let bins = Bins::new();
    if max {
        for bin in &bins.0 {
            bin.store(u64::MAX, Relaxed);
        }
    } else {
        // 512 completed initial and confirmation reads. Short grants dominate
        // Channel waits, with wider tails for global admission and pool/SQL.
        for series in [0, 3, 6, 9, 24, 27, 30, 33] {
            let groups: &[u64] = match series {
                0 | 6 => &[442, 55, 10, 4, 1],
                3 | 9 => &[43, 41, 38, 50, 86, 88, 66, 34, 25, 30, 11],
                24 | 30 => &[47, 34, 53, 94, 139, 80, 53, 11, 1],
                _ => &[0, 0, 24, 139, 172, 128, 31, 10, 5, 3],
            };
            for (bucket, count) in groups.iter().enumerate() {
                bins.0[series * BUCKETS + bucket].store(*count, Relaxed);
            }
        }
    }
    bins.snapshot()
}

#[cfg(test)]
mod tests;

#[cfg(feature = "internal-bench")]
pub fn benchmark_stage(measured: bool, adjacent: bool, backdate_ns: u64, cancelled: bool) {
    if !measured {
        std::hint::black_box((adjacent, backdate_ns, cancelled));
        return;
    }
    let caller = Caller::SubscriptionInitial;
    let started = Instant::now();
    let started = if backdate_ns == 0 {
        started
    } else {
        started - Duration::from_nanos(backdate_ns)
    };
    let pool = Timer::work(caller, Work::PoolAcquire, started);
    std::hint::black_box((adjacent, backdate_ns, cancelled));
    if adjacent {
        let boundary = Instant::now();
        if let Some(timer) = pool {
            timer.finish_at(Outcome::Success, boundary);
        }
        if let Some(timer) = Timer::work(caller, Work::Sql, boundary) {
            timer.finish(Outcome::Success);
        }
    } else if !cancelled && let Some(timer) = pool {
        timer.finish(Outcome::Success);
    }
}
