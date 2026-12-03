use super::super::post;
use super::{
    Fixture, admission_rejections,
    audit::Audit,
    delivery::{Observation, monitor},
    preparation::{PreparedOutage, PreparedSampler},
    stats::Stats,
    targets::storm_audience,
    wire::{Failure, Transport, attempt, subscribe},
};
use futures_util::FutureExt;
use rand::{RngExt, SeedableRng, rngs::StdRng};
use serde_json::{Value, json};
use std::{panic::AssertUnwindSafe, time::Duration};
use tokio::{
    sync::{mpsc, watch},
    task::JoinSet,
    time::{Instant, sleep, sleep_until, timeout_at},
};

fn backoff(rng: &mut StdRng, attempt: usize, full_jitter: bool) -> Duration {
    let cap = (500_u64 << attempt.min(5)).min(10_000);
    let ms = if full_jitter {
        // The web and WASM controllers floor random * cap.
        (rng.random::<f64>() * cap as f64).floor() as u64
    } else {
        rng.random_range(cap / 2..=cap * 3 / 2)
    };
    Duration::from_millis(ms)
}

pub(super) struct Schedule {
    pub(super) limit: usize,
    pub(super) seed: u64,
    pub(super) full_jitter: bool,
    pub(super) production: bool,
}

pub(super) async fn measure(
    f: &Fixture,
    tokens: Vec<String>,
    outage: PreparedOutage,
    schedule: Schedule,
    summary: &mut Value,
) {
    let (progress, mut updates) = mpsc::unbounded_channel();
    let (first, mut deliveries) = mpsc::unbounded_channel();
    let (issued, mut sampler_attempts) = mpsc::unbounded_channel();
    let (stop, stop_rx) = watch::channel(false);
    let mut readers = JoinSet::new();
    let start = Instant::now();
    let deadline = start + Duration::from_secs(180);
    let count = tokens.len();
    let PreparedOutage {
        sampler,
        storm_audit,
    } = outage;
    let (sample_org, sample_channel) = (sampler.organization, sampler.audience.channel);
    let sample_task = tokio::spawn(sample(
        sampler,
        start,
        schedule.full_jitter,
        stop_rx.clone(),
        issued,
    ));
    for (index, token) in tokens.into_iter().enumerate() {
        let address = f.server.address;
        let audience = storm_audience(f.channel, index, schedule.production);
        let (progress, first, stop_rx) = (progress.clone(), first.clone(), stop_rx.clone());
        let Schedule {
            limit,
            seed,
            full_jitter,
            ..
        } = schedule;
        readers.spawn(async move {
            let mut audit = Audit::default();
            let mut rng = StdRng::seed_from_u64(seed.wrapping_add(index as u64));
            for n in 0..limit {
                let next = Instant::now() + backoff(&mut rng, n, full_jitter);
                if next >= deadline {
                    break;
                }
                sleep_until(next).await;
                match attempt(address, &token, audience, deadline, &mut audit).await {
                    Ok((socket, ms)) => {
                        progress.send((index, n + 1, Ok(ms))).unwrap();
                        drop(progress);
                        let observed = monitor(socket, audience, stop_rx, audit, Some(first)).await;
                        return (true, observed);
                    }
                    Err(error) => progress.send((index, n + 1, Err(error))).unwrap(),
                }
            }
            (
                false,
                Observation {
                    audit,
                    live: Default::default(),
                    failure: None,
                },
            )
        });
    }
    drop(progress);
    drop(first);

    let mut stats = Stats::default();
    let mut attempts = vec![0; count];
    while let Some((index, attempt, outcome)) = updates.recv().await {
        attempts[index] = attempt;
        stats.record(outcome);
    }
    let elapsed = start.elapsed();
    let recovered = stats.successes();

    let delivery_deadline = Instant::now() + Duration::from_secs(30);
    let canonical = if recovered > 0 {
        timeout_at(
            delivery_deadline,
            AssertUnwindSafe(post(f, f.channel)).catch_unwind(),
        )
        .await
        .ok()
        .and_then(Result::ok)
    } else {
        None
    };
    let timed_out = canonical.is_some()
        && timeout_at(delivery_deadline, async {
            for _ in 0..recovered {
                if deliveries.recv().await.is_none() {
                    break;
                }
            }
        })
        .await
        .is_err();

    // Keep reading through the last sampler reply and a bounded duplicate-observation window.
    let mut attempted_subscribes = 0;
    while sampler_attempts.recv().await.is_some() {
        attempted_subscribes += 1;
    }
    sleep(Duration::from_millis(100)).await;
    stop.send_replace(true);

    let mut delivered = 0;
    let mut recovered_clients = 0;
    let mut audit = storm_audit;
    while let Some(outcome) = readers.join_next().await {
        let (recovered, observed) = outcome.unwrap();
        let received = observed.live.canonical(canonical.as_ref());
        delivered += usize::from(received);
        audit.merge(observed.audit);
        audit.delivery_loss += usize::from(!received);
        if let Some(failure) = observed.failure {
            stats.failure(failure);
        } else if recovered && timed_out && !observed.live.received() {
            stats.failure(Failure::Transport(Transport::Timeout));
        } else {
            recovered_clients += usize::from(recovered);
        }
    }

    let sample = sample_task.await.unwrap();
    let (rejections, sample_rejections) = admission_rejections(f, sample_org, sample_channel);
    let mut sampler_summary = json!({"attempted_subscribes": attempted_subscribes, "accounts": 2,
        "authorization_violations": sample.audit.authorization_violations, "delivery_loss": sample.audit.delivery_loss});
    let sample_outcomes = sample.stats.write(
        sample.elapsed,
        std::iter::repeat_n(1, attempted_subscribes),
        sample_rejections,
        &mut sampler_summary,
    );
    audit.merge(sample.audit);
    summary["sampler"] = sampler_summary;
    summary["clients"] = json!(count);
    summary["recovered_clients"] = json!(recovered_clients);
    summary["attempts_limit"] = json!(schedule.limit);
    summary["seed"] = json!(schedule.seed);
    summary["jitter"] = json!(if schedule.full_jitter {
        "full"
    } else {
        "legacy"
    });
    summary["full_recovery_s"] =
        json!((recovered_clients == count).then_some(elapsed.as_secs_f64()));
    summary["live_deliveries"] = json!(delivered);
    summary["live_delivery_target"] = json!(count);
    summary["live_delivery_errors"] = json!(audit.delivery_loss);
    summary["delivery_loss"] = json!(audit.delivery_loss);
    summary["authorization_violations"] = json!(audit.authorization_violations);
    summary["all_received_live_message"] = json!(delivered == count);
    summary["live_post_failed"] = json!(recovered > 0 && canonical.is_none());
    let mut outcomes = stats.write(elapsed, attempts, rejections, summary);
    summary["subscription_errors"] = json!(
        summary["subscription_errors"].as_u64().unwrap()
            + summary["sampler"]["subscription_errors"].as_u64().unwrap()
    );
    outcomes.merge(sample_outcomes);
    for failure in sample.post_subscribe_failures {
        outcomes.record(&failure);
    }
    outcomes.write(summary);
}

struct SampleResult {
    stats: Stats,
    post_subscribe_failures: Vec<Failure>,
    audit: Audit,
    elapsed: Duration,
}

async fn sample(
    target: PreparedSampler,
    start: Instant,
    full_jitter: bool,
    stop: watch::Receiver<bool>,
    issued: mpsc::UnboundedSender<()>,
) -> SampleResult {
    let mut tasks = JoinSet::new();
    // Place one shot every 10 ms across the main clients' first jitter window.
    let offset = if full_jitter { 0 } else { 250 };
    let audience = target.audience;
    for (index, mut socket) in target.sockets.into_iter().enumerate() {
        let (stop, issued) = (stop.clone(), issued.clone());
        tasks.spawn(async move {
            let mut audit = Audit::default();
            sleep_until(start + Duration::from_millis(offset + index as u64 * 10)).await;
            issued.send(()).unwrap();
            let outcome = subscribe(
                &mut socket,
                audience,
                Instant::now() + Duration::from_secs(30),
                &mut audit,
            )
            .await;
            let elapsed = start.elapsed();
            // Hold the sender through the reply so the receiver can wait for all attempts.
            drop(issued);
            let observed = match &outcome {
                Ok(_) => monitor(socket, audience, stop, audit, None).await,
                Err(_) => Observation {
                    audit,
                    live: Default::default(),
                    failure: None,
                },
            };
            (outcome, elapsed, observed)
        });
    }
    drop(issued);
    let mut stats = Stats::default();
    let mut post_subscribe_failures = Vec::new();
    let mut audit = target.setup_audit;
    let mut elapsed = Duration::ZERO;
    while let Some(result) = tasks.join_next().await {
        let (outcome, completed, observed) = result.unwrap();
        elapsed = elapsed.max(completed);
        stats.record(outcome);
        audit.merge(observed.audit);
        if let Some(failure) = observed.failure {
            post_subscribe_failures.push(failure);
        }
    }
    SampleResult {
        stats,
        post_subscribe_failures,
        audit,
        elapsed,
    }
}
