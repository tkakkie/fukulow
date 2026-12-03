use super::targets::SAMPLER_COUNT;
use serde_json::{Value, json};

const FORMAL_CLIENTS: usize = 10_000;

pub(super) fn evaluate(summary: &Value) -> Value {
    let recovery = matches!(summary["phase"].as_str(), Some("backoff" | "production"));
    let production = summary["phase"] == "production";
    let mut checks = json!({});
    for key in [
        "subscription_errors",
        "unexplained_abnormal",
        "delivery_loss",
        "authorization_violations",
    ] {
        checks[key] = check(summary[key].clone(), json!(0));
    }
    checks["invalid"] = check(summary["invalid"].clone(), json!(false));
    if summary["phase"] == "throughput" {
        checks["completed"] = check(summary["completed"].clone(), json!(true));
    }
    if recovery {
        for key in [
            "clients",
            "recovered_clients",
            "live_deliveries",
            "live_delivery_target",
        ] {
            checks[key] = check(summary[key].clone(), json!(FORMAL_CLIENTS));
        }
        check_sampler(&summary["sampler"], &mut checks);
    }
    if production {
        let distribution = &summary["account_distribution"];
        checks["fixed_account_distribution"] = check(
            json!({
                "mapping": distribution["mapping"],
                "accounts": distribution["accounts"],
                "clients_per_full_account": distribution["clients_per_full_account"],
                "clients_on_last_account": distribution["clients_on_last_account"],
                "matches_fixture_assignment": distribution["matches_fixture_assignment"],
            }),
            json!({
                "mapping": "floor(client_index / 32)",
                "accounts": 313,
                "clients_per_full_account": 32,
                "clients_on_last_account": 16,
                "matches_fixture_assignment": true,
            }),
        );
        let classes = &summary["outcome_classes"];
        let attributed = classes["known_overload"]["total"]
            .as_u64()
            .zip(classes["intended_refusal"]["total"].as_u64())
            .and_then(|(overload, intended)| overload.checked_add(intended));
        checks["every_refusal_attributed"] = check(
            json!(attributed.is_some() && json!(attributed) == summary["failed_outcomes"]),
            json!(true),
        );
    }
    let pass = checks
        .as_object()
        .unwrap()
        .values()
        .all(|check| check["pass"] == true);
    json!({
        "pass": pass,
        "recovery_checks_applicable": recovery,
        "production_checks_applicable": production,
        "checks": checks,
    })
}

fn check_sampler(sampler: &Value, checks: &mut Value) {
    let successes = sampler["successes"].as_u64();
    let classified = ["known_overload", "intended_refusal", "unexplained_abnormal"]
        .into_iter()
        .try_fold(0_u64, |total, class| {
            total.checked_add(sampler["outcome_classes"][class]["total"].as_u64()?)
        });
    let accounted = successes
        .zip(classified)
        .and_then(|(successes, classified)| successes.checked_add(classified));
    checks["sampler_completeness"] = check(
        json!({
            "attempted_subscribes": sampler["attempted_subscribes"],
            "accounted_subscribes": accounted,
            "all_failures_classified": classified.is_some_and(|count| sampler["failed_outcomes"] == count),
        }),
        json!({
            "attempted_subscribes": SAMPLER_COUNT,
            "accounted_subscribes": SAMPLER_COUNT,
            "all_failures_classified": true,
        }),
    );
    checks["sampler_p95_valid"] = check(
        json!(
            successes.is_some_and(|count| count >= 1)
                && sampler["subscribe_p95_ms"]
                    .as_f64()
                    .is_some_and(f64::is_finite)
        ),
        json!(true),
    );
}

fn check(actual: Value, expected: Value) -> Value {
    json!({"pass": actual == expected, "actual": actual, "expected": expected})
}

use super::{
    stats::Stats,
    wire::{Failure, Handshake, Http503, Transport},
};
use std::time::Duration;

fn formal_recovery_summary(phase: &str) -> Value {
    let mut sampler_stats = Stats::default();
    for ms in 1..=50 {
        sampler_stats.record(Ok(f64::from(ms)));
    }
    let mut sampler = json!({"attempted_subscribes": 50});
    sampler_stats.write(Duration::from_secs(1), [1; 50], None, &mut sampler);

    let mut summary = json!({
        "phase": phase, "invalid": false, "clients": 10_000, "recovered_clients": 10_000,
        "live_deliveries": 10_000, "live_delivery_target": 10_000,
        "delivery_loss": 0, "authorization_violations": 0, "sampler": sampler,
        "account_distribution": {
            "mapping": "floor(client_index / 32)", "accounts": 313,
            "clients_per_full_account": 32, "clients_on_last_account": 16,
            "matches_fixture_assignment": true,
        },
    });
    Stats::default().write(Duration::from_secs(1), [], None, &mut summary);
    summary
}

fn assert_only_failure(summary: &Value, key: &str) {
    let required = evaluate(summary);
    let failed: Vec<_> = required["checks"]
        .as_object()
        .unwrap()
        .iter()
        .filter_map(|(key, check)| (check["pass"] != true).then_some(key.as_str()))
        .collect();
    assert_eq!(failed, [key], "expected only {key} to fail");
    assert_eq!(required["pass"], false);
}

#[test]
fn throughput_requires_completion_without_failed_outcomes() {
    let mut summary = json!({
        "phase": "throughput", "invalid": false, "completed": true, "failed_outcomes": 0,
        "subscription_errors": 0, "unexplained_abnormal": 0, "delivery_loss": 0,
        "authorization_violations": 0,
    });
    assert_eq!(evaluate(&summary)["pass"], true);
    summary["completed"] = json!(false);
    assert_only_failure(&summary, "completed");
    summary["completed"] = json!(true);
    summary["failed_outcomes"] = json!(1);
    summary["unexplained_abnormal"] = json!(1);
    assert_only_failure(&summary, "unexplained_abnormal");
}

#[test]
fn formal_recovery_requires_each_population_count() {
    for phase in ["backoff", "production"] {
        let summary = formal_recovery_summary(phase);
        assert_eq!(evaluate(&summary)["pass"], true);
        for key in [
            "clients",
            "recovered_clients",
            "live_deliveries",
            "live_delivery_target",
        ] {
            let mut incomplete = summary.clone();
            incomplete[key] = json!(9_999);
            assert_only_failure(&incomplete, key);
        }
    }
}

#[test]
fn formal_recovery_requires_complete_sampler_accounting() {
    for phase in ["backoff", "production"] {
        let summary = formal_recovery_summary(phase);
        for attempts in [49, 51] {
            let mut incomplete = summary.clone();
            incomplete["sampler"]["attempted_subscribes"] = json!(attempts);
            assert_only_failure(&incomplete, "sampler_completeness");
        }

        let mut incomplete = summary.clone();
        incomplete["sampler"]["successes"] = json!(49);
        assert_only_failure(&incomplete, "sampler_completeness");

        let mut unclassified = summary.clone();
        unclassified["sampler"]["failed_outcomes"] = json!(1);
        assert_only_failure(&unclassified, "sampler_completeness");

        let mut missing_class = summary;
        missing_class["sampler"]["outcome_classes"]
            .as_object_mut()
            .unwrap()
            .remove("intended_refusal");
        assert_only_failure(&missing_class, "sampler_completeness");
    }
}

#[test]
fn formal_recovery_requires_a_finite_sampler_p95() {
    for phase in ["backoff", "production"] {
        let summary = formal_recovery_summary(phase);
        assert_eq!(summary["sampler"]["subscribe_p95_ms"], 48.0);
        let mut missing = summary.clone();
        missing["sampler"]
            .as_object_mut()
            .unwrap()
            .remove("subscribe_p95_ms");
        assert_only_failure(&missing, "sampler_p95_valid");

        let mut non_finite = summary;
        // JSON summaries represent non-finite numbers as null.
        non_finite["sampler"]["subscribe_p95_ms"] = json!(f64::NAN);
        assert_only_failure(&non_finite, "sampler_p95_valid");
    }
}

#[test]
fn formal_recovery_requires_a_successful_sampler_sample() {
    let mut summary = formal_recovery_summary("production");
    for successes in [1, 0] {
        summary["sampler"]["successes"] = json!(successes);
        summary["sampler"]["failed_outcomes"] = json!(50 - successes);
        summary["sampler"]["outcome_classes"]["known_overload"]["total"] = json!(50 - successes);
        if successes == 1 {
            assert_eq!(evaluate(&summary)["pass"], true);
        } else {
            assert_only_failure(&summary, "sampler_p95_valid");
        }
    }
}

#[test]
fn formal_production_checks_allow_known_overload_and_require_fixed_assignment() {
    let summary = formal_recovery_summary("production");
    for (field, value) in [
        ("mapping", json!("different mapping")),
        ("accounts", json!(314)),
        ("clients_per_full_account", json!(31)),
        ("clients_on_last_account", json!(15)),
        ("matches_fixture_assignment", json!(false)),
    ] {
        let mut mismatch = summary.clone();
        mismatch["account_distribution"][field] = value;
        assert_only_failure(&mismatch, "fixed_account_distribution");
    }
    let mut unattributed = summary;
    unattributed["failed_outcomes"] = json!(1);
    assert_only_failure(&unattributed, "every_refusal_attributed");
}

#[test]
fn classified_handshakes_do_not_fail_required() {
    for phase in ["throughput", "backoff", "production"] {
        let mut summary = formal_recovery_summary(phase);
        summary["completed"] = json!(true);
        let mut stats = Stats::default();
        for transport in [
            Transport::TcpRefused,
            Transport::TcpReset,
            Transport::Timeout,
        ] {
            stats.failure(Failure::Handshake(Handshake::Transport(transport)));
        }
        for refusal in [Http503::ShuttingDown, Http503::SocketLimit] {
            stats.failure(Failure::Handshake(Handshake::Http {
                status: 503,
                refusal,
            }));
        }
        stats.write(Duration::from_secs(1), [], None, &mut summary);
        assert_eq!(summary["handshake_errors"], 5);
        assert_eq!(summary["known_overload"], 4);
        assert_eq!(summary["outcome_classes"]["intended_refusal"]["total"], 1);
        assert_eq!(evaluate(&summary)["pass"], true, "{phase}");
    }
}

#[test]
fn known_sampler_1011_does_not_fail_required() {
    for phase in ["backoff", "production"] {
        let mut summary = formal_recovery_summary(phase);
        let mut stats = Stats::default();
        for _ in 0..49 {
            stats.record(Ok(1.0));
        }
        stats.record(Err(Failure::Close {
            code: Some(1011),
            admission: Some("channel_rejection"),
        }));
        let mut sampler = json!({"attempted_subscribes": 50});
        let outcomes = stats.write(Duration::from_secs(1), [1; 50], None, &mut sampler);
        assert_eq!(sampler["close_frames_1011"], 1);
        assert_eq!(sampler["known_overload"], 1);
        summary["sampler"] = sampler;
        outcomes.write(&mut summary);
        assert_eq!(evaluate(&summary)["pass"], true, "{phase}");
    }
}

#[test]
fn unexplained_handshake_fails_the_unexplained_abnormal_check() {
    let mut summary = formal_recovery_summary("backoff");
    let mut stats = Stats::default();
    stats.failure(Failure::Handshake(Handshake::Http {
        status: 503,
        refusal: Http503::Unknown,
    }));
    stats.write(Duration::from_secs(1), [], None, &mut summary);
    assert_eq!(
        summary["outcome_classes"]["unexplained_abnormal"]["by_subclass"],
        json!({"http_503_unattributed": 1}),
    );
    assert_only_failure(&summary, "unexplained_abnormal");
}

#[test]
fn formal_recovery_requires_zero_errors_and_a_valid_setup() {
    let summary = formal_recovery_summary("production");
    for (key, value) in [
        ("subscription_errors", json!(1)),
        ("delivery_loss", json!(1)),
        ("authorization_violations", json!(1)),
        ("invalid", json!(true)),
    ] {
        let mut rejected = summary.clone();
        rejected[key] = value;
        assert_only_failure(&rejected, key);
    }
}
