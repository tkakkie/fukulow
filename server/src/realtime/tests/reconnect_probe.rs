use super::{
    Client, ClientMessage, Fixture, PgPool, ServerEvent, Uuid, Value, control, delivery_next,
    fixture, json, post, try_connect_at, tungstenite::Message,
};
use futures_util::FutureExt;
use rand::{RngExt, SeedableRng, rngs::StdRng};
use std::{
    collections::BTreeMap,
    net::SocketAddr,
    panic::AssertUnwindSafe,
    process::Command,
    time::{Duration, Instant},
};
use tokio::{
    sync::{Barrier, mpsc, watch},
    task::JoinSet,
    time::{Instant as Deadline, sleep, timeout, timeout_at},
};

struct Setup {
    phase: String,
    finished: bool,
}

impl Drop for Setup {
    fn drop(&mut self) {
        if !self.finished {
            println!(
                "\n{}",
                json!({"phase": self.phase, "status": "INVALID setup"})
            );
        }
    }
}

#[derive(Debug)]
enum Failure {
    Handshake,
    Close(Option<u16>),
    Subscription,
}

async fn attempt(
    address: SocketAddr,
    token: &str,
    channel: Uuid,
) -> Result<(Client, f64), Failure> {
    let mut socket = try_connect_at(address, token)
        .await
        .map_err(|_| Failure::Handshake)?;
    let start = Instant::now();
    control(
        &mut socket,
        ClientMessage::Subscribe {
            channel_id: channel,
            after_seq: 0,
            history_generation: None,
        },
    )
    .await
    .map_err(|_| Failure::Subscription)?;
    match delivery_next(&mut socket, None).await {
        Some(Ok(Message::Text(text))) => {
            let ms = start.elapsed().as_secs_f64() * 1_000.0;
            match serde_json::from_str::<ServerEvent>(&text) {
                Ok(ServerEvent::Subscribed {
                    channel_id,
                    caught_up_seq: 0,
                    ..
                }) if channel_id == channel => Ok((socket, ms)),
                _ => Err(Failure::Subscription),
            }
        }
        Some(Ok(Message::Close(frame))) => Err(Failure::Close(frame.map(|f| f.code.into()))),
        _ => Err(Failure::Subscription),
    }
}

fn admission_rejections(f: &Fixture) -> usize {
    // This fixture-local hook records rejection at admission, before the 1011 write.
    f.state
        .message_delivery
        .take_watermark_events(&f.state.pool)
        .into_iter()
        .filter(|(org, channel, event)| {
            *org == f.organization
                && *channel == f.channel
                && matches!(*event, "channel_rejection" | "global_rejection")
        })
        .count()
}

fn command_output(program: &str, args: &[&str]) -> Option<String> {
    let output = Command::new(program).args(args).output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn host_facts() -> Value {
    let sysctl = |key| command_output("sysctl", &["-n", key]);
    let (backlog_key, ports) = match std::env::consts::OS {
        "macos" => (
            "kern.ipc.somaxconn",
            sysctl("net.inet.ip.portrange.first")
                .zip(sysctl("net.inet.ip.portrange.last"))
                .map(|(first, last)| format!("{first} {last}")),
        ),
        _ => (
            "net.core.somaxconn",
            std::fs::read_to_string("/proc/sys/net/ipv4/ip_local_port_range").ok(),
        ),
    };
    let somaxconn = sysctl(backlog_key).and_then(|value| value.parse::<u32>().ok());
    let ports = ports
        .map(|value| {
            value
                .split_whitespace()
                .map(str::parse::<u16>)
                .collect::<Result<Vec<_>, _>>()
        })
        .and_then(Result::ok);
    // Both probes use TcpListener::bind. Cargo.lock's Mio uses listen(128)
    // on macOS/Linux, and the kernel caps the backlog at somaxconn.
    let listener_backlog = 128;
    json!({
        "os": command_output("uname", &["-smr"]),
        "somaxconn_key": backlog_key,
        "somaxconn": somaxconn,
        "ulimit_n": command_output("sh", &["-c", "ulimit -n"]),
        "ephemeral_port_range": ports,
        "listener_backlog_requested": listener_backlog,
        "listener_backlog_effective": somaxconn.map(|max| max.min(listener_backlog)),
    })
}

#[derive(Default)]
struct Stats {
    latencies: Vec<f64>,
    handshake_errors: usize,
    closes_1011: usize,
    other_closes: usize,
    subscription_errors: usize,
}

impl Stats {
    fn record(&mut self, outcome: Result<f64, Failure>) {
        match outcome {
            Ok(ms) => self.latencies.push(ms),
            Err(Failure::Handshake) => self.handshake_errors += 1,
            Err(Failure::Close(Some(1011))) => self.closes_1011 += 1,
            Err(Failure::Close(_)) => self.other_closes += 1,
            Err(Failure::Subscription) => self.subscription_errors += 1,
        }
    }

    fn report(
        mut self,
        rejections: usize,
        elapsed: Duration,
        attempts: impl IntoIterator<Item = usize>,
        mut summary: Value,
    ) {
        self.latencies.sort_by(f64::total_cmp);
        let percentile = |p: f64| {
            let rank = (self.latencies.len() as f64 * p).ceil() as usize;
            rank.checked_sub(1).map(|index| self.latencies[index])
        };
        let mut histogram = BTreeMap::new();
        for count in attempts {
            *histogram.entry(count).or_insert(0usize) += 1;
        }
        summary["elapsed_s"] = json!(elapsed.as_secs_f64());
        summary["successes"] = json!(self.latencies.len());
        summary["successes_per_s"] = json!(self.latencies.len() as f64 / elapsed.as_secs_f64());
        summary["subscribe_p50_ms"] = json!(percentile(0.50));
        summary["subscribe_p95_ms"] = json!(percentile(0.95));
        summary["subscribe_p99_ms"] = json!(percentile(0.99));
        summary["admission_rejections_1011"] = json!(rejections);
        summary["close_frames_1011"] = json!(self.closes_1011);
        summary["other_close_frames"] = json!(self.other_closes);
        summary["handshake_errors"] = json!(self.handshake_errors);
        summary["subscription_errors"] = json!(self.subscription_errors);
        summary["attempts_histogram"] = json!(histogram);
        println!("\n{summary}");
    }
}

async fn throughput(f: &Fixture, workers: usize, rounds: usize, host: Value) {
    let barrier = std::sync::Arc::new(Barrier::new(workers + 1));
    let mut tasks = JoinSet::new();
    for _ in 0..workers {
        let barrier = barrier.clone();
        let (address, token, channel) = (f.server.address, f.token.clone(), f.channel);
        tasks.spawn(async move {
            let mut outcomes = Vec::with_capacity(rounds);
            barrier.wait().await;
            let _ = timeout(Duration::from_secs(120), async {
                for _ in 0..rounds {
                    outcomes.push(attempt(address, &token, channel).await.map(|(_, ms)| ms));
                }
            })
            .await;
            outcomes
        });
    }
    let start = Instant::now();
    barrier.wait().await;
    let mut stats = Stats::default();
    let mut attempted = 0;
    while let Some(result) = tasks.join_next().await {
        let outcomes = result.unwrap();
        attempted += outcomes.len();
        for outcome in outcomes {
            stats.record(outcome);
        }
    }
    let elapsed = start.elapsed();
    stats.report(
        admission_rejections(f),
        elapsed,
        std::iter::repeat_n(1, attempted),
        json!({
            "phase": "throughput",
            "host": host,
            "workers": workers,
            "rounds": rounds,
            "completed": attempted == workers * rounds,
            "full_recovery_s": null,
            "all_received_live_message": null,
        }),
    );
}

async fn prepare_outage(f: &Fixture, count: usize) {
    let (outage, outage_rx) = watch::channel(false);
    let mut readers = JoinSet::new();
    for index in 0..count {
        let (mut socket, _) = timeout(
            Duration::from_secs(30),
            attempt(f.server.address, &f.token, f.channel),
        )
        .await
        .unwrap_or_else(|_| panic!("setup client {index} timed out"))
        .unwrap_or_else(|error| panic!("setup client {index} failed: {error:?}"));
        let mut outage_rx = outage_rx.clone();
        readers.spawn(async move {
            // Poll socket failures first if a failure and the outage signal are both ready.
            tokio::select! {
                biased;
                frame = delivery_next(&mut socket, None) => {
                    panic!("setup client {index} lost its subscription: {frame:?}");
                }
                result = outage_rx.changed() => result.unwrap(),
            }
        });
        if let Some(result) = readers.try_join_next() {
            result.unwrap();
        }
    }
    outage.send_replace(true);
    while let Some(result) = readers.join_next().await {
        result.unwrap();
    }
}

fn backoff(rng: &mut StdRng, attempt: usize, full_jitter: bool) -> Duration {
    let cap = (500_u64 << attempt.min(5)).min(10_000);
    let ms = if full_jitter {
        // web/src/reconnect.ts and the WASM controller both floor random * cap.
        (rng.random::<f64>() * cap as f64).floor() as u64
    } else {
        rng.random_range(cap / 2..=cap * 3 / 2)
    };
    Duration::from_millis(ms)
}

async fn recovery(
    f: &Fixture,
    count: usize,
    limit: usize,
    seed: u64,
    full_jitter: bool,
    host: Value,
) {
    let (progress, mut updates) = mpsc::unbounded_channel();
    let mut readers = JoinSet::new();
    let start = Instant::now();
    let deadline = Deadline::now() + Duration::from_secs(180);
    for index in 0..count {
        let (address, token, channel) = (f.server.address, f.token.clone(), f.channel);
        let progress = progress.clone();
        readers.spawn(async move {
            let mut rng = StdRng::seed_from_u64(seed.wrapping_add(index as u64));
            let socket = timeout_at(deadline, async {
                for n in 0..limit {
                    sleep(backoff(&mut rng, n, full_jitter)).await;
                    match attempt(address, &token, channel).await {
                        Ok((socket, ms)) => {
                            progress.send((index, n + 1, Ok(ms))).unwrap();
                            return Some(socket);
                        }
                        Err(error) => progress.send((index, n + 1, Err(error))).unwrap(),
                    }
                }
                None
            })
            .await;
            drop(progress);
            let mut socket = socket.ok().flatten()?;
            match delivery_next(&mut socket, None).await {
                Some(Ok(Message::Text(text))) => {
                    let value: Value = serde_json::from_str(&text).ok()?;
                    (value["type"] == "message" && value["seq"] == 1)
                        .then(|| value["message"].clone())
                }
                _ => None,
            }
        });
    }
    drop(progress);
    let mut stats = Stats::default();
    let mut attempts = vec![0; count];
    while let Some((index, attempt, outcome)) = updates.recv().await {
        attempts[index] = attempt;
        stats.record(outcome);
    }
    let elapsed = start.elapsed();
    let rejections = admission_rejections(f);
    let recovered = stats.latencies.len();
    // Fast clients keep responding to Pings while the slower clients retry.
    let mut live_deliveries = 0;
    let _ = timeout(Duration::from_secs(30), async {
        if recovered > 0 {
            let canonical = AssertUnwindSafe(post(f, f.channel))
                .catch_unwind()
                .await
                .ok();
            while let Some(result) = readers.join_next().await {
                if let (Some(canonical), Ok(Some(message))) = (&canonical, result) {
                    live_deliveries += usize::from(message == *canonical);
                }
            }
        }
    })
    .await;
    stats.report(
        rejections,
        elapsed,
        attempts,
        json!({
            "phase": "backoff",
            "host": host,
            "clients": count,
            "attempts_limit": limit,
            "seed": seed,
            "jitter": if full_jitter { "full" } else { "legacy" },
            "full_recovery_s": (recovered == count).then_some(elapsed.as_secs_f64()),
            "live_deliveries": live_deliveries,
            "all_received_live_message": live_deliveries == count,
        }),
    );
}

#[fukulow_test::test]
#[ignore = "manual release popular-Channel throughput and reconnect recovery (#212)"]
async fn measure_popular_channel_watermark_reconnects(pool: PgPool) {
    let phase = std::env::var("MEASURE_RECONNECT_MODE").unwrap_or_else(|_| "throughput".into());
    let mut setup = Setup {
        phase,
        finished: false,
    };
    let positive = |name: &str, default: usize| -> usize {
        let value = std::env::var(name).map_or(default, |v| v.parse().unwrap());
        assert!(value > 0, "{name} must be positive");
        value
    };
    let host = host_facts();
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(20)
        .connect_with((*pool.connect_options()).clone())
        .await
        .unwrap();
    let f = fixture(&pool).await;
    match setup.phase.as_str() {
        "throughput" => {
            let workers = positive("WORKERS", 128);
            let rounds = positive("ATTEMPTS", 40);
            setup.finished = true;
            throughput(&f, workers, rounds, host).await;
        }
        "backoff" => {
            let count = positive("CLIENTS", 10_000);
            let limit = positive("ATTEMPTS", 20);
            let seed = std::env::var("SEED").map_or(199, |v| v.parse::<u64>().unwrap());
            let full_jitter = match std::env::var("JITTER").as_deref() {
                Ok("full") => true,
                Ok("legacy") | Err(std::env::VarError::NotPresent) => false,
                _ => panic!("JITTER must be legacy or full"),
            };
            prepare_outage(&f, count).await;
            admission_rejections(&f);
            setup.finished = true;
            recovery(&f, count, limit, seed, full_jitter, host).await;
        }
        _ => panic!("MEASURE_RECONNECT_MODE must be throughput or backoff"),
    }
}
