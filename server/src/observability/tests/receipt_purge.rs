use super::{Capture, RECEIPT_PURGE_MEASUREMENT_TARGET, init, subscriber};
use serde_json::{Value, json};

fn emit_sweep() {
    tracing::trace!(target: RECEIPT_PURGE_MEASUREMENT_TARGET, event = "receipt_discovery_sweep");
}

#[test]
fn receipt_purge_measurement_preserves_the_log_allowlist() {
    let output = Capture::default();
    for enabled in [false, true] {
        tracing::subscriber::with_default(subscriber(output.clone(), false, enabled), || {
            emit_sweep();
            tracing::debug!(target: "fukulow", event = "app_debug");
            tracing::error!(target: "sqlx::query", event = "dependency_error");
        });

        let events = output.events();
        assert_eq!(events.len(), usize::from(enabled), "{}", output.text());
        if enabled {
            assert_eq!(events[0]["target"], "fukulow_receipt_purge_measurement");
            assert_eq!(
                events[0]["fields"],
                json!({"event": "receipt_discovery_sweep"})
            );
        }
    }
}

#[test]
fn receipt_purge_measurement_env_requires_exactly_one() {
    const CHILD: &str = "FUKULOW_TEST_RECEIPT_PURGE_MEASUREMENT_CHILD";
    const FLAG: &str = "FUKULOW_RECEIPT_PURGE_MEASUREMENT";
    const TEST: &str =
        "observability::tests::receipt_purge::receipt_purge_measurement_env_requires_exactly_one";
    if std::env::var_os(CHILD).is_some() {
        init().unwrap();
        emit_sweep();
        return;
    }

    for value in [
        None,
        Some(""),
        Some("0"),
        Some("true"),
        Some(" 1"),
        Some("1 "),
        Some("1"),
    ] {
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", TEST, "--nocapture"])
            .env(CHILD, "1")
            .env_remove(FLAG);
        if let Some(value) = value {
            command.env(FLAG, value);
        }
        let output = command.output().unwrap();
        let stdout = String::from_utf8(output.stdout).unwrap();
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(
            output.status.success() && stdout.contains(TEST),
            "{FLAG}={value:?}: {stdout}{stderr}"
        );
        if value == Some("1") {
            let event: Value = serde_json::from_str(&stderr).unwrap();
            assert_eq!(event["level"], "TRACE");
            assert_eq!(event["target"], RECEIPT_PURGE_MEASUREMENT_TARGET);
            assert_eq!(event["fields"]["event"], "receipt_discovery_sweep");
        } else {
            assert!(stderr.is_empty(), "{FLAG}={value:?}: {stderr}");
        }
    }
}
