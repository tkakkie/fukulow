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
        checks["failed_outcomes"] = check(summary["failed_outcomes"].clone(), json!(0));
    }
    if recovery {
        for key in ["recovered_clients", "live_deliveries"] {
            checks[key] = check(summary[key].clone(), json!(FORMAL_CLIENTS));
        }
    }
    if production {
        checks["unintended_handshake_errors"] =
            check(summary["unintended_handshake_errors"].clone(), json!(0));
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
            .map(|(overload, intended)| overload + intended);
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

fn check(actual: Value, expected: Value) -> Value {
    json!({"pass": actual == expected, "actual": actual, "expected": expected})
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
    assert_eq!(evaluate(&summary)["pass"], false, "incomplete throughput");
    summary["completed"] = json!(true);
    summary["failed_outcomes"] = json!(1);
    assert_eq!(
        evaluate(&summary)["pass"],
        false,
        "failed throughput outcome"
    );
}

#[test]
fn formal_production_checks_allow_known_overload_and_require_fixed_assignment() {
    let mut summary = json!({
        "phase": "production", "invalid": false, "recovered_clients": 10_000,
        "live_deliveries": 10_000, "subscription_errors": 0, "unexplained_abnormal": 0,
        "delivery_loss": 0, "authorization_violations": 0, "unintended_handshake_errors": 0,
        "failed_outcomes": 5,
        "outcome_classes": {"known_overload": {"total": 4}, "intended_refusal": {"total": 1}},
        "account_distribution": {
            "mapping": "floor(client_index / 32)", "accounts": 313,
            "clients_per_full_account": 32, "clients_on_last_account": 16,
            "matches_fixture_assignment": true,
        },
    });
    assert_eq!(evaluate(&summary)["pass"], true);
    summary["unintended_handshake_errors"] = json!(1);
    assert_eq!(
        evaluate(&summary)["pass"],
        false,
        "unintended handshake error"
    );
    summary["unintended_handshake_errors"] = json!(0);
    summary["failed_outcomes"] = json!(6);
    assert_eq!(
        evaluate(&summary)["checks"]["every_refusal_attributed"]["pass"],
        false
    );
    summary["failed_outcomes"] = json!(5);
    summary["account_distribution"]["matches_fixture_assignment"] = json!(false);
    assert_eq!(
        evaluate(&summary)["checks"]["fixed_account_distribution"]["pass"],
        false
    );
    summary["recovered_clients"] = json!(200);
    assert_eq!(
        evaluate(&summary)["checks"]["recovered_clients"]["pass"],
        false
    );
}
