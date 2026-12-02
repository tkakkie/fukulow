//! Opt-in, paired measurement of the production telemetry operations.
use fukulow_server::{
    database::PoolBenchmark,
    observability::{benchmark_stage, watermark_timing_snapshot, with_benchmark_subscriber},
};
use std::{
    hint::black_box,
    sync::{
        Barrier,
        atomic::{AtomicBool, Ordering::Relaxed},
    },
    thread,
    time::{Duration, Instant},
};

const OPS: usize = 300_000;
const WARMUPS: usize = 2;
const PAIRS: usize = 9;
const MIX_NS: [u64; 5] = [0, 11_000, 800_000, 102_000_000, 5_000_000_001];

#[derive(Clone, Copy, Debug)]
enum Case {
    Pool,
    PoolMixed,
    PoolCuts,
    Stage,
    StageMixed,
    Adjacent,
}

impl Case {
    fn run(self, pool: &PoolBenchmark, measured: bool, index: usize) {
        match self {
            Self::Pool | Self::PoolCuts => pool.cycle(measured, 0),
            Self::PoolMixed => pool.cycle(measured, index % 4),
            Self::Stage => benchmark_stage(measured, false, 0, false),
            Self::StageMixed => benchmark_stage(
                measured,
                false,
                MIX_NS[index % MIX_NS.len()],
                index.is_multiple_of(4),
            ),
            Self::Adjacent => benchmark_stage(measured, true, 0, false),
        }
    }

    fn stages(self) -> usize {
        if matches!(self, Self::Adjacent) { 2 } else { 1 }
    }
}

fn arm(pool: &PoolBenchmark, workers: usize, case: Case, measured: bool) -> Duration {
    let ready = Barrier::new(workers + 1);
    let done = Barrier::new(workers + 1);
    let stopping = AtomicBool::new(false);
    thread::scope(|threads| {
        let cutter = (measured && matches!(case, Case::PoolCuts)).then(|| {
            threads.spawn(|| {
                while !stopping.load(Relaxed) {
                    pool.cut();
                    thread::park_timeout(Duration::from_secs(1));
                }
            })
        });
        for _ in 0..workers {
            threads.spawn(|| {
                ready.wait();
                for index in 0..OPS {
                    case.run(pool, measured, index);
                }
                done.wait();
            });
        }
        let started = Instant::now();
        ready.wait();
        done.wait();
        let elapsed = started.elapsed();
        stopping.store(true, Relaxed);
        if let Some(cutter) = cutter {
            cutter.thread().unpark();
        }
        elapsed
    })
}

fn distribute_retries(pool: &PoolBenchmark, workers: usize) -> Result<u64, &'static str> {
    let ready = Barrier::new(workers);
    thread::scope(|threads| {
        let mut joins = Vec::new();
        for _ in 0..workers {
            joins.push(threads.spawn(|| {
                ready.wait();
                (0..OPS)
                    .map(|_| black_box(pool.count_retries()))
                    .sum::<u64>()
            }));
        }
        joins.into_iter().try_fold(0, |sum, worker| {
            worker
                .join()
                .map(|value| value + sum)
                .map_err(|_| "retry worker failed")
        })
    })
}

fn snapshot_ns(iterations: u64) -> u128 {
    let started = Instant::now();
    for _ in 0..iterations {
        black_box(watermark_timing_snapshot());
    }
    started.elapsed().as_nanos() / u128::from(iterations)
}

fn full_row_ns(pool: &PoolBenchmark, iterations: u64) -> Result<u128, Box<dyn std::error::Error>> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let _entered = runtime.enter();
    let db =
        sqlx::postgres::PgPoolOptions::new().connect_lazy("postgres://127.0.0.1:1/benchmark")?;
    Ok(with_benchmark_subscriber(|| {
        let started = Instant::now();
        for sequence in 1..=iterations {
            pool.report(&db, sequence, watermark_timing_snapshot);
        }
        started.elapsed().as_nanos() / u128::from(iterations)
    }))
}

fn populate_reporter_bins() {
    for index in 0..512 {
        benchmark_stage(true, true, MIX_NS[index % MIX_NS.len()], false);
        benchmark_stage(true, false, MIX_NS[index % MIX_NS.len()], true);
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mode = std::env::args().nth(1);
    let pool = PoolBenchmark::new();
    // Standalone modes allow OS accounting of snapshot CPU and whole-row CPU.
    match mode.as_deref() {
        Some("--snapshot-only") => {
            populate_reporter_bins();
            println!("reporter,snapshot_ns={}", snapshot_ns(1_000_000));
            return Ok(());
        }
        Some("--row-only") => {
            populate_reporter_bins();
            println!("reporter,full_row_ns={}", full_row_ns(&pool, 1_000_000)?);
            return Ok(());
        }
        _ => {}
    }
    let gates_only = mode.as_deref() == Some("--gates-only");
    println!(
        "case,workers,pair,baseline_ns,candidate_ns,added_ns,baseline_ops_per_s,candidate_ops_per_s"
    );
    for workers in [1, 4, 8, 16] {
        for case in [
            Case::Pool,
            Case::Stage,
            Case::Adjacent,
            Case::StageMixed,
            Case::PoolMixed,
            Case::PoolCuts,
        ] {
            if gates_only
                && (!matches!(workers, 1 | 8) || !matches!(case, Case::Pool | Case::Stage))
            {
                continue;
            }
            for trial in 0..WARMUPS + PAIRS {
                let (base, candidate) = if trial % 2 == 0 {
                    (
                        arm(&pool, workers, case, false),
                        arm(&pool, workers, case, true),
                    )
                } else {
                    let candidate = arm(&pool, workers, case, true);
                    (arm(&pool, workers, case, false), candidate)
                };
                if trial < WARMUPS {
                    continue;
                }
                let normalize =
                    |elapsed: Duration| elapsed.as_secs_f64() * 1e9 / (OPS * case.stages()) as f64;
                let added = normalize(candidate) - normalize(base);
                let operations = (workers * OPS * case.stages()) as f64;
                println!(
                    "{case:?},{workers},{},{:.2},{:.2},{added:.2},{:.0},{:.0}",
                    trial - WARMUPS + 1,
                    normalize(base),
                    normalize(candidate),
                    operations / base.as_secs_f64(),
                    operations / candidate.as_secs_f64()
                );
            }
        }
        if !gates_only {
            let retries = distribute_retries(&pool, workers)?;
            println!("cas_retries,{workers},{retries},{}", workers * OPS);
        }
    }
    if !gates_only {
        println!(
            "reporter,snapshot_ns={},full_row_ns={}",
            snapshot_ns(10_000),
            full_row_ns(&pool, 10_000)?
        );
    }
    Ok(())
}
