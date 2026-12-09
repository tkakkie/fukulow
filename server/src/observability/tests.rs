use super::*;
use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
    middleware,
    routing::post,
};
use serde_json::Value;
use std::io;
use tower::ServiceExt;
use tracing::instrument::WithSubscriber;

mod capture;
mod receipt_purge;
pub(crate) use capture::Capture;

#[test]
fn revocation_hold_metrics_report_every_outcome() {
    use RevocationMetric::*;
    let output = Capture::default();
    tracing::subscriber::with_default(output.subscriber(), || {
        let metrics = Metrics::new();
        let counters = [
            (Held, "revocation_held"),
            (Delivered, "revocation_delivered_after_hold"),
            (RegistrationCap, "revocation_retired_registration_cap"),
            (GlobalCap, "revocation_retired_global_cap"),
            (Timeout, "revocation_retired_timeout"),
            (Retries, "revocation_retired_retries"),
            (Fenced, "revocation_retired_fenced"),
            (RecheckError, "revocation_recheck_errors"),
        ];
        for (index, (metric, _)) in counters.iter().enumerate() {
            for _ in 0..=index {
                metrics.revocations.count(*metric);
            }
        }
        metrics.report();
        let events = output.events();
        assert_eq!(events.len(), 1);
        let fields = &events[0]["fields"];
        assert_eq!(fields["event"], "metrics");
        for (index, (_, field)) in counters.iter().enumerate() {
            assert_eq!(fields[*field], index + 1, "{field}");
        }
    });
}

#[test]
fn task_panics_never_echo_payloads_or_secrets() {
    const CHILD: &str = "FUKULOW_TEST_PANIC_CHILD";
    if std::env::var_os(CHILD).is_some() {
        init().unwrap();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let task = tokio::spawn(async {
                panic!("worker panic payload postgres://user:secret-worker-password@localhost/db");
            });
            assert!(task.await.unwrap_err().is_panic());
            let task = tokio::task::spawn_blocking(|| {
                panic!("blocking panic payload secret-blocking-password");
            });
            assert!(task.await.unwrap_err().is_panic());
        });
        return;
    }
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "observability::tests::task_panics_never_echo_payloads_or_secrets",
            "--nocapture",
        ])
        .env(CHILD, "1")
        .env("RUST_BACKTRACE", "full")
        .output()
        .unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    for text in [&stdout, &stderr] {
        for forbidden in [
            "secret-",
            "postgres://",
            "worker panic payload",
            "blocking panic payload",
        ] {
            assert!(!text.contains(forbidden), "{text}");
        }
    }
    let events: Vec<Value> = stderr
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(events.len(), 2);
    for event in events {
        assert_eq!(
            event,
            serde_json::json!({"level":"ERROR", "target":"fukulow", "fields":{"event":"panic"}})
        );
    }
}

#[test]
fn revocation_measurement_is_off_by_default_and_with_zero() {
    const CHILD: &str = "FUKULOW_TEST_REVOCATION_MEASUREMENT_CHILD";
    const FLAG: &str = "FUKULOW_REVOCATION_MEASUREMENT";
    const TEST: &str =
        "observability::tests::revocation_measurement_is_off_by_default_and_with_zero";
    if std::env::var_os(CHILD).is_some() {
        init().unwrap();
        tracing::trace!(target: REVOCATION_MEASUREMENT_TARGET, event = "measurement_test");
        return;
    }

    for value in [None, Some("0"), Some("1")] {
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
            output.status.success(),
            "{FLAG}={value:?}: {stdout}{stderr}"
        );
        assert!(stdout.contains(TEST), "{stdout}");
        assert!(!stdout.contains("measurement_test"), "{stdout}");
        if value == Some("1") {
            assert!(
                stderr.lines().any(|line| {
                    serde_json::from_str::<Value>(line).is_ok_and(|event| {
                        event["level"] == "TRACE"
                            && event["target"] == REVOCATION_MEASUREMENT_TARGET
                            && event["fields"]["event"] == "measurement_test"
                    })
                }),
                "expected a measurement trace: {stderr}"
            );
        } else {
            assert!(stderr.is_empty(), "{FLAG}={value:?}: {stderr}");
        }
    }
}

#[test]
fn revocation_hold_samples_require_opt_in() {
    const CHILD: &str = "FUKULOW_TEST_REVOCATION_HOLDS_CHILD";
    const FLAG: &str = "FUKULOW_REVOCATION_MEASUREMENT";
    const TEST: &str = "observability::tests::revocation_hold_samples_require_opt_in";
    if std::env::var_os(CHILD).is_some() {
        init().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .start_paused(true)
            .build()
            .unwrap();
        runtime.block_on(async {
            let sampler = crate::spawn_revocation_holds_sampler();
            assert_eq!(sampler.is_some(), std::env::var(FLAG).as_deref() == Ok("1"));
            tokio::time::sleep(Duration::from_millis(600)).await;
            if let Some(sampler) = sampler {
                sampler.abort();
                assert!(sampler.await.unwrap_err().is_cancelled());
            }
        });
        return;
    }

    for value in [None, Some("0"), Some("1")] {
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
            output.status.success(),
            "{FLAG}={value:?}: {stdout}{stderr}"
        );
        assert!(stdout.contains(TEST), "{stdout}");
        if value != Some("1") {
            assert!(stderr.is_empty(), "{FLAG}={value:?}: {stderr}");
            assert!(!stdout.contains("revocation_holds_sample"), "{stdout}");
            continue;
        }
        let events: Vec<Value> = stderr
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(events.len(), 4, "{stderr}");
        for pair in events.as_chunks::<2>().0 {
            assert_eq!(pair[0]["fields"]["event"], "revocation_holds_sample");
            assert_eq!(pair[1]["fields"]["event"], "notice_permit_sample");
            assert_eq!(pair[1]["target"], REVOCATION_MEASUREMENT_TARGET);
        }
        let mut previous_ms = 0.0;
        for event in events.into_iter().step_by(2) {
            assert_eq!(event["target"], REVOCATION_MEASUREMENT_TARGET);
            let fields = event["fields"].as_object().unwrap();
            assert_eq!(fields.len(), 5);
            assert_eq!(fields["event"], "revocation_holds_sample");
            assert_eq!(fields["active_holds"], 0);
            assert_eq!(fields["high_water_mark"], 0);
            assert_eq!(fields["retry_attempts"], 0);
            let server_ms = fields["server_ms"].as_f64().unwrap();
            assert!(server_ms.is_finite() && server_ms >= previous_ms);
            previous_ms = server_ms;
        }
    }
}

#[test]
fn notice_permit_sample_event_fields() {
    use notice_permits::{NoticeCaller::Retry, WaitGuard};

    let output = Capture::default();
    let gauges = notice_permits::NoticePermitGauges::default();
    tracing::subscriber::with_default(output.subscriber(), || gauges.emit());
    assert!(output.events().is_empty());

    tracing::subscriber::with_default(output.measurement_subscriber(), || gauges.emit());
    let events = output.events();
    assert_eq!(events.len(), 1);
    let event = &events[0];
    assert_eq!(event["target"], REVOCATION_MEASUREMENT_TARGET);
    let fields = event["fields"].as_object().unwrap();
    assert_eq!(fields["event"], "notice_permit_sample");
    assert!(fields["server_ms"].as_f64().unwrap().is_finite());
    let mut expected = vec!["event".to_owned(), "server_ms".to_owned()];
    for field in [
        "permits_total",
        "all_pass_in_flight",
        "all_pass_statements",
        "all_pass_us_total",
    ] {
        expected.push(field.to_owned());
    }
    for caller in ["retry", "handoff", "publish", "revoked", "scoped"] {
        for field in [
            "waiting",
            "holding",
            "holding_checked_out",
            "granted",
            "wait_abandoned",
            "wait_count",
            "wait_granted_us_total",
            "wait_abandoned_us_total",
            "hold_us_total",
            "pool_wait_us_total",
            "statement_us_total",
        ] {
            expected.push(format!("{caller}.{field}"));
        }
        for ms in [1, 5, 10, 50, 100, 250, 500, 1000, 2500, 5000] {
            expected.push(format!("{caller}.wait_le_{ms}_ms"));
        }
    }
    for caller in ["retry", "handoff"] {
        for outcome in ["before", "after"] {
            expected.push(format!("{caller}.deadline_exits_{outcome}_attempt"));
        }
    }
    expected.sort();
    assert_eq!(fields.keys().cloned().collect::<Vec<_>>(), expected);
    for name in &expected {
        if name != "event" && name != "server_ms" {
            assert_eq!(fields[name], 0, "{name}");
        }
    }

    WaitGuard::new(&gauges, Retry).grant().finish();
    drop(WaitGuard::new(&gauges, Retry));
    tracing::subscriber::with_default(output.measurement_subscriber(), || gauges.emit());
    let events = output.events();
    let fields = &events[1]["fields"];
    assert_eq!(fields["retry.granted"], 1);
    assert_eq!(fields["retry.wait_abandoned"], 1);
    assert_eq!(fields["retry.wait_count"], 2);
}

#[tokio::test]
async fn request_spans_redact_secrets_and_use_templates_and_generated_ids() {
    let output = Capture::default();
    async {
        let app = Router::new()
            .route("/objects/{id}", post(|| async {
                // Dependency diagnostics must stay disabled even at ERROR.
                tracing::error!(target: "sqlx::query", sql = "secret-sql-parameter");
                database_failure(&sqlx::Error::Protocol("secret-error-detail".into()));
                StatusCode::INTERNAL_SERVER_ERROR
            }))
            .fallback(|| async { StatusCode::NOT_FOUND })
            .layer(middleware::from_fn(request));
        for path in ["/objects/secret-path?token=secret-query", "/secret-fallback?token=secret-query"] {
            let response = app.clone().oneshot(Request::builder().method("POST").uri(path)
                .header("cookie", "secret-cookie")
                .header("authorization", "Bearer secret-bearer")
                .header("x-request-id", "secret-inbound-id")
                .header("x-setup-token", "secret-setup-header")
                .body(Body::from(r#"{"password":"secret-password","setup_token":"secret-setup","invite_token":"secret-invite","body":"secret-message"}"#)).unwrap()).await.unwrap();
            assert!(response.status().is_client_error() || response.status().is_server_error());
        }
        // Extension methods are arbitrary input and must not become log fields.
        let _ = app.oneshot(Request::builder().method("secret-method").uri("/objects/secret-path")
            .body(Body::empty()).unwrap()).await.unwrap();
    }.with_subscriber(output.subscriber()).await;
    assert!(!output.text().contains("secret-"), "{}", output.text());
    let events = output.events();
    let requests: Vec<_> = events
        .iter()
        .filter(|e| e["fields"]["event"] == "http_completed")
        .collect();
    assert_eq!(requests.len(), 3);
    let mut ids = std::collections::HashSet::new();
    for (index, event) in requests.iter().enumerate() {
        let span = &event["span"];
        assert!(ids.insert(uuid::Uuid::parse_str(span["request_id"].as_str().unwrap()).unwrap()));
        assert_eq!(
            span["route"],
            if index == 1 {
                "<unmatched>"
            } else {
                "/objects/{id}"
            }
        );
        assert_eq!(span["method"], if index == 2 { "OTHER" } else { "POST" });
        assert_eq!(span["status"], [500, 404, 405][index]);
        assert!(span["duration_ms"].as_f64().unwrap() >= 0.0);
        assert_eq!(span.as_object().unwrap().len(), 6);
    }
    assert_eq!(events[0]["fields"]["event"], "database_failure");
    assert_eq!(
        events[0]["span"]["request_id"],
        requests[0]["span"]["request_id"]
    );
}

#[derive(Debug)]
struct SensitiveDatabaseError;
impl std::fmt::Display for SensitiveDatabaseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("secret-display")
    }
}
impl std::error::Error for SensitiveDatabaseError {}
impl sqlx::error::DatabaseError for SensitiveDatabaseError {
    fn message(&self) -> &str {
        "secret-message"
    }
    fn code(&self) -> Option<std::borrow::Cow<'_, str>> {
        Some("secret-code".into())
    }
    fn constraint(&self) -> Option<&str> {
        Some("secret-constraint")
    }
    fn table(&self) -> Option<&str> {
        Some("secret-table")
    }
    fn as_error(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
        self
    }
    fn as_error_mut(&mut self) -> &mut (dyn std::error::Error + Send + Sync + 'static) {
        self
    }
    fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync + 'static> {
        self
    }
    fn kind(&self) -> sqlx::error::ErrorKind {
        sqlx::error::ErrorKind::Other
    }
}

#[test]
fn database_errors_never_format_sensitive_details_or_sources() {
    let output = Capture::default();
    tracing::subscriber::with_default(output.subscriber(), || {
        for error in [
            sqlx::Error::Database(Box::new(SensitiveDatabaseError)),
            sqlx::Error::Configuration(Box::new(io::Error::other("secret-configuration"))),
            sqlx::Error::Io(io::Error::other(
                "secret-cookie-bearer-password-setup-invite-body",
            )),
            sqlx::Error::Protocol("secret-protocol".into()),
            sqlx::Error::PoolTimedOut,
            sqlx::Error::PoolClosed,
            sqlx::Error::Io(io::Error::new(io::ErrorKind::TimedOut, "secret-deadline")),
            sqlx::Error::Io(io::Error::new(
                io::ErrorKind::WouldBlock,
                "secret-admission",
            )),
        ] {
            database_failure(&error);
        }
    });
    let text = output.text();
    assert!(!text.contains("secret"), "{text}");
    assert!(!text.contains("SensitiveDatabaseError"));
    let kinds: Vec<_> = output
        .events()
        .into_iter()
        .map(|e| e["fields"]["kind"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        kinds,
        [
            "database",
            "other",
            "io",
            "other",
            "pool_timeout",
            "pool_closed",
            "deadline"
        ]
    );
}

#[tokio::test(start_paused = true)]
async fn aggregates_have_fixed_cardinality_and_admission_flood_is_silent() {
    let output = Capture::default();
    async {
        let metrics = Metrics::new();
        for kind in Admission::ALL {
            for _ in 0..10_000 { metrics.reject(kind); }
        }
        for code in 0..=u16::MAX {
            let (index, _) = close_bucket(Some(code));
            metrics.closes[index].fetch_add(1, Relaxed);
        }
        assert!(output.text().is_empty());
        let reporter = report_metrics(&metrics).instrument(tracing::info_span!(target: TARGET, "request", request_id = "secret-correlation"));
        tokio::pin!(reporter);
        tokio::select! { _ = &mut reporter => unreachable!(), _ = tokio::time::sleep(INTERVAL - Duration::from_millis(1)) => {} }
        assert!(output.text().is_empty());
        tokio::select! { _ = &mut reporter => unreachable!(), _ = tokio::time::sleep(Duration::from_millis(2)) => {} }
        let events = output.events();
        assert!(!output.text().contains("secret-correlation"));
        assert_eq!(events.len(), 19);
        assert_eq!(events[0]["fields"]["admission_rejections"], 180_000);
        assert_eq!(events[0]["fields"]["close_1011"], 1);
        assert_eq!(events[0]["fields"]["close_4008"], 1);
        assert_eq!(events[0]["fields"]["close_other"], 65_530);
        for (event, kind) in events[1..].iter().zip(Admission::ALL) {
            assert_eq!(event["fields"], serde_json::json!({"event":"admission_rejected", "kind":kind.name(), "count":10_000}));
            assert_eq!(event["span"], serde_json::json!({"name":"aggregates"}));
        }
        let fields = events[0]["fields"].as_object().unwrap();
        assert_eq!(fields.len(), 20);
        assert!(fields.keys().all(|key| [
            "event", "interval_seconds", "active_websockets", "close_1001", "close_1011",
            "close_4001", "close_4003", "close_4008", "close_4029", "close_other",
            "peer_or_transport_end", "admission_rejections", "revocation_held",
            "revocation_delivered_after_hold", "revocation_retired_registration_cap",
            "revocation_retired_global_cap", "revocation_retired_timeout", "revocation_retired_retries",
            "revocation_retired_fenced", "revocation_recheck_errors",
        ].contains(&key.as_str())));
    }.with_subscriber(output.subscriber()).await;
}

#[tokio::test]
async fn active_socket_guard_releases_on_cancellation_and_normal_exit() {
    let metrics = Metrics::new();
    let guard = metrics.socket();
    assert_eq!(metrics.active.load(Relaxed), 1);
    drop(guard);
    assert_eq!(metrics.active.load(Relaxed), 0);
    let pending = async {
        let _guard = metrics.socket();
        std::future::pending::<()>().await;
    };
    assert!(
        tokio::time::timeout(Duration::from_millis(1), pending)
            .await
            .is_err()
    );
    assert_eq!(metrics.active.load(Relaxed), 0);
}

#[test]
fn socket_close_counters_and_lifecycle_logs_use_only_fixed_codes() {
    let output = Capture::default();
    tracing::subscriber::with_default(output.subscriber(), || {
        let metrics = Metrics::new();
        let guard = metrics.socket();
        metrics.report();
        for code in [
            Some(1011),
            Some(4008),
            Some(1001),
            Some(4001),
            Some(4003),
            Some(4029),
            Some(4999),
            None,
        ] {
            metrics.closed(code);
        }
        assert_eq!(
            metrics
                .closes
                .iter()
                .map(|value| value.load(Relaxed))
                .collect::<Vec<_>>(),
            vec![1; 8]
        );
        drop(guard);
        metrics.report();
    });
    let events = output.events();
    assert_eq!(events[0]["fields"]["event"], "websocket_opened");
    assert_eq!(events[1]["fields"]["active_websockets"], 1);
    assert_eq!(events.last().unwrap()["fields"]["active_websockets"], 0);
    for event in &events {
        assert!(
            !event_contains_unbucketed_close_code(event),
            "unbucketed Close code in log event {event}"
        );
    }
    let codes: Vec<_> = events
        .iter()
        .filter_map(|e| e["fields"]["code"].as_str())
        .collect();
    assert_eq!(
        codes,
        [
            "1011",
            "4008",
            "1001",
            "4001",
            "4003",
            "4029",
            "other",
            "peer_or_transport"
        ]
    );
}

fn event_contains_unbucketed_close_code(event: &Value) -> bool {
    fn contains_code(value: &Value) -> bool {
        match value {
            Value::Number(number) => number.as_f64() == Some(4999.0),
            Value::String(text) => text.contains("4999"),
            Value::Array(items) => items.iter().any(contains_code),
            Value::Object(fields) => fields
                .iter()
                .any(|(name, value)| name.contains("4999") || contains_code(value)),
            _ => false,
        }
    }

    event
        .as_object()
        .expect("expected a JSON log event object")
        .iter()
        .any(|(name, value)| name != "timestamp" && (name.contains("4999") || contains_code(value)))
}

#[test]
fn socket_close_log_check_ignores_top_level_timestamp() {
    let event = serde_json::from_str(
        r#"{"timestamp":"2026-12-07T00:00:00.4999Z","fields":{"code":"other"}}"#,
    )
    .unwrap();
    assert!(!event_contains_unbucketed_close_code(&event));
}

#[test]
fn socket_close_log_check_detects_unbucketed_code_in_event_data() {
    for line in [
        r#"{"fields":{"code":4999}}"#,
        r#"{"fields":{"message":"closed with code 4999"}}"#,
        r#"{"span":{"timestamp":"4999"}}"#,
        r#"{"spans":[{"code":4999}]}"#,
        r#"{"fields":{"close_4999":1}}"#,
    ] {
        let event = serde_json::from_str(line).unwrap();
        assert!(event_contains_unbucketed_close_code(&event), "{line}");
    }
}
