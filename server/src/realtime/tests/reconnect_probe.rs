mod audit;
mod correlation;
mod delivery;
mod fixture;
mod host;
mod pg_statements;
mod preparation;
mod recovery;
mod required;
mod stats;
mod targets;
mod timing;
mod wire;
mod wire_compat;

use super::{Fixture, PgPool, Uuid};
use audit::{Audience, Audit};
use fixture::{admission_rejections, distribution, watermark_timing};
use serde_json::{Value, json};
use sqlx::testing::{TestArgs, TestFn};
use stats::Stats;
use std::{
    panic::{AssertUnwindSafe, catch_unwind, resume_unwind},
    sync::Arc,
    time::Duration,
};
use targets::targets;
use tokio::{sync::Barrier, task::JoinSet, time::Instant};
use wire::attempt;

fn positive(name: &str, default: usize) -> usize {
    let value = std::env::var(name).map_or(default, |v| {
        v.parse()
            .unwrap_or_else(|_| panic!("{name} must be a positive integer"))
    });
    assert!(value > 0, "{name} must be positive");
    value
}

fn phase() -> String {
    std::env::var("MEASURE_RECONNECT_MODE").unwrap_or_else(|_| "throughput".into())
}

async fn throughput(
    f: &Fixture,
    workers: usize,
    rounds: usize,
    capture: Option<pg_statements::Capture>,
    summary: &mut Value,
) {
    let barrier = Arc::new(Barrier::new(workers + 1));
    let mut tasks = JoinSet::new();
    let deadline = Instant::now() + Duration::from_secs(120);
    for _ in 0..workers {
        let barrier = barrier.clone();
        let (address, token, channel) = (f.server.address, f.token.clone(), f.channel);
        tasks.spawn(async move {
            let mut outcomes = Vec::with_capacity(rounds);
            let mut audit = Audit::default();
            let audience = Audience {
                channel,
                receives_channel_activity: false,
            };
            barrier.wait().await;
            for _ in 0..rounds {
                if Instant::now() >= deadline {
                    break;
                }
                outcomes.push(
                    attempt(address, &token, audience, deadline, &mut audit)
                        .await
                        .map(|(_, ms)| ms),
                );
            }
            (outcomes, audit)
        });
    }
    let start = Instant::now();
    barrier.wait().await;
    let mut stats = Stats::default();
    let mut attempted = 0;
    let mut audit = Audit::default();
    while let Some(result) = tasks.join_next().await {
        let (outcomes, observed) = result.unwrap();
        audit.merge(observed);
        attempted += outcomes.len();
        for outcome in outcomes {
            stats.record(outcome);
        }
    }
    let elapsed = start.elapsed();
    let (rejections, _) = admission_rejections(f, Uuid::nil(), Uuid::nil());
    summary["delivery_loss"] = json!(audit.delivery_loss);
    summary["authorization_violations"] = json!(audit.authorization_violations);
    summary["workers"] = json!(workers);
    summary["rounds"] = json!(rounds);
    summary["completed"] = json!(attempted == workers * rounds);
    if let Some(capture) = capture {
        let evidence = capture.finish(stats.successes()).await;
        if evidence["invalid"] == true {
            summary["invalid"] = json!(true);
            summary["invalid_reason"] = evidence["reason"].clone();
        }
        summary["pg_stat_statements"] = evidence;
    }
    stats.write(
        elapsed,
        std::iter::repeat_n(1, attempted),
        rejections,
        summary,
    );
}

async fn run(pool: PgPool) -> Value {
    let phase = phase();
    let production = phase == "production";
    assert!(
        matches!(phase.as_str(), "throughput" | "backoff" | "production"),
        "MEASURE_RECONNECT_MODE must be throughput, backoff or production"
    );
    let role = std::env::var("RECONNECT_APP_ROLE").ok();
    let pg_statements = std::env::var("RECONNECT_PG_STAT_STATEMENTS").ok();
    assert!(
        role.is_none() || phase == "throughput",
        "RECONNECT_APP_ROLE requires throughput"
    );
    assert!(
        pg_statements.is_none() || pg_statements.as_deref() == Some("1") && phase == "throughput",
        "RECONNECT_PG_STAT_STATEMENTS=1 requires throughput"
    );
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(20)
        .connect_with((*pool.connect_options()).clone())
        .await
        .expect("connect 20-connection probe pool");
    let f = fixture::fixture(&pool, production, role.as_deref()).await;
    let app_superuser: bool =
        sqlx::query_scalar("SELECT rolsuper FROM pg_roles WHERE rolname = current_user")
            .fetch_one(&f.state.pool)
            .await
            .expect("verify probe application role");
    assert!(
        role.is_none() || app_superuser,
        "superuser override requires a superuser test database"
    );
    let mut summary = json!({
        "record": "reconnect_probe",
        "phase": phase,
        "invalid": false,
        "invalid_reason": null,
        "host": host::host_facts(),
        "app_superuser": app_superuser,
        "full_recovery_s": null,
        "all_received_live_message": null,
        "live_deliveries": null,
        "live_delivery_target": null,
        "sampler": null,
        "pg_stat_statements": null,
    });
    let before;
    if phase == "throughput" {
        let workers = positive("WORKERS", 128);
        let rounds = positive("ATTEMPTS", 40);
        let capture = if pg_statements.is_some() {
            Some(pg_statements::Capture::start(&pool).await)
        } else {
            None
        };
        before = watermark_timing();
        throughput(&f, workers, rounds, capture, &mut summary).await;
    } else {
        let count = positive("CLIENTS", 10_000);
        let limit = positive("ATTEMPTS", 20);
        let seed =
            std::env::var("SEED").map_or(199, |v| v.parse::<u64>().expect("SEED must be a u64"));
        let full_jitter = match std::env::var("JITTER").as_deref() {
            Ok("full") => true,
            Ok("legacy") if !production => false,
            Err(std::env::VarError::NotPresent) => production,
            _ => panic!("JITTER must be legacy or full, and production requires full"),
        };
        summary["account_distribution"] = distribution(count, production);
        let targets = targets(&pool, &f, count, production).await;
        if production {
            summary["account_distribution"]["matches_fixture_assignment"] =
                json!(targets.fixed_production_distribution);
        }
        match preparation::prepare_outage(&f, &targets, production).await {
            Ok(outage) => {
                admission_rejections(&f, Uuid::nil(), Uuid::nil());
                before = watermark_timing();
                recovery::measure(
                    &f,
                    targets.tokens,
                    outage,
                    recovery::Schedule {
                        limit,
                        seed,
                        full_jitter,
                        production,
                    },
                    &mut summary,
                )
                .await;
            }
            Err(setup) => {
                before = None;
                summary["invalid"] = json!(true);
                summary["status"] = json!("INVALID setup");
                summary["invalid_reason"] = json!(format!(
                    "{} {} failed: {:?}",
                    setup.stage, setup.index, setup.failure
                ));
                summary["delivery_loss"] = json!(setup.audit.delivery_loss);
                summary["authorization_violations"] = json!(setup.audit.authorization_violations);
                let (rejections, _) = admission_rejections(&f, Uuid::nil(), Uuid::nil());
                let mut stats = Stats::default();
                stats.failure(setup.failure);
                stats.write(Duration::ZERO, [1], rejections, &mut summary);
            }
        }
    }
    summary["watermark_stage_timing"] = timing::work_since(before);
    drop(f);
    pool.close().await;
    summary
}

async fn run_in_test_scope(pool: PgPool) -> Result<(), String> {
    let mut summary = crate::test_support::run(run(pool)).await;
    summary["required"] = required::evaluate(&summary);
    println!("\n{summary}");
    if summary["invalid"] == true {
        return Err(summary["invalid_reason"].to_string());
    }
    Ok(())
}

#[test]
#[ignore = "manual release popular-Channel throughput and reconnect recovery (#212)"]
fn measure_popular_channel_watermark_reconnects() -> Result<(), String> {
    // Use the same SQLx database lifecycle as #[fukulow_test::test], with setup inside
    // the unwind boundary so database provisioning and migration failures also emit JSON.
    let result = catch_unwind(AssertUnwindSafe(|| {
        let mut args = TestArgs::new(concat!(
            module_path!(),
            "::measure_popular_channel_watermark_reconnects"
        ));
        args.migrator(&sqlx::migrate!("./migrations"));
        let test: fn(PgPool) -> _ = run_in_test_scope;
        test.run_test(args)
    }));
    match result {
        Ok(outcome) => outcome,
        Err(error) => {
            let reason = error
                .downcast_ref::<String>()
                .map(String::as_str)
                .or_else(|| error.downcast_ref::<&str>().copied())
                .unwrap_or("probe panicked");
            let mut summary = json!({
                "record": "reconnect_probe",
                "phase": phase(),
                "invalid": true,
                "status": "INVALID setup",
                "invalid_reason": reason,
            });
            summary["required"] = required::evaluate(&summary);
            println!("\n{summary}");
            resume_unwind(error);
        }
    }
}
