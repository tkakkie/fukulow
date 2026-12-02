use super::*;
use outcome::{Class, classify};
use std::io;
use tokio_tungstenite::tungstenite::{Error, http::Response};

#[test]
fn post_upgrade_reset_is_unexplained() {
    assert_eq!(
        classify(&Failure::Transport(Transport::TcpReset)),
        (Class::UnexplainedAbnormal, "post_upgrade_tcp_reset")
    );
}

#[test]
fn pre_upgrade_reset_is_known_overload() {
    assert_eq!(
        classify(&Failure::Handshake(Handshake::Transport(
            Transport::TcpReset
        ))),
        (Class::KnownOverload, "pre_upgrade_tcp_reset")
    );
}

#[test]
fn unmatched_1011_is_unexplained() {
    assert_eq!(
        classify(&Failure::Close {
            code: Some(1011),
            admission: None
        }),
        (Class::UnexplainedAbnormal, "close_1011_unmatched")
    );
}

#[test]
fn matched_1011_is_known_overload() {
    for (admission, subclass) in [
        ("channel_rejection", "close_1011_channel_rejection"),
        ("global_rejection", "close_1011_global_rejection"),
    ] {
        assert_eq!(
            classify(&Failure::Close {
                code: Some(1011),
                admission: Some(admission)
            }),
            (Class::KnownOverload, subclass)
        );
    }
}

#[test]
fn historical_reconciliation_moves_only_matched_1011_outcomes() {
    for (events, matched, unmatched) in [
        (
            1,
            1,
            json!({"close_1011_unmatched": 1, "subscribe_error_reply": 1}),
        ),
        (3, 2, json!({"subscribe_error_reply": 1})),
    ] {
        let mut outcomes = Outcomes::default();
        for _ in 0..2 {
            outcomes.record(&Failure::Close {
                code: Some(1011),
                admission: None,
            });
        }
        outcomes.record(&Failure::SubscriptionError);
        outcomes.reconcile(events);
        let mut summary = json!({});
        outcomes.write(&mut summary);
        assert_eq!(summary["failed_outcomes"], 3);
        assert_eq!(summary["abnormal_disconnects_by_class"], unmatched);
        assert_eq!(
            summary["outcome_classes"]["known_overload"],
            json!({"total": matched, "by_subclass": {"close_1011_reconciled": matched}})
        );
    }
}

#[tokio::test]
async fn handshake_requires_a_decoded_socket_limit_body_even_with_evidence() {
    use super::super::{super::Server, correlation, wire::connect};
    use axum::{
        Router,
        http::{HeaderMap, StatusCode},
    };
    use tokio::time::Instant;

    for body in ["", r#"{"error":"socket_limit""#, "not json"] {
        let server = Server::start(
            Router::new().fallback(move |headers: HeaderMap| async move {
                let id = headers[correlation::HEADER]
                    .to_str()
                    .unwrap()
                    .parse()
                    .unwrap();
                correlation::take(id).unwrap().set("socket_limit").unwrap();
                (StatusCode::SERVICE_UNAVAILABLE, body)
            }),
        )
        .await;
        let token = format!("{}.probe", uuid::Uuid::nil());
        let outcome = connect(
            server.address,
            &token,
            Instant::now() + Duration::from_secs(5),
        )
        .await
        .map(|_| 0.0);
        let mut stats = Stats::default();
        stats.record(outcome);
        let mut summary = json!({});
        stats.write(Duration::from_secs(1), [1], None, &mut summary);
        assert_eq!(
            summary["handshake_errors_by_class"],
            json!({"http_5xx": 1}),
            "body {body:?}"
        );
        assert_eq!(summary["unintended_handshake_errors"], 1);
    }
}

#[test]
fn zero_elapsed_preserves_the_invalid_setup_summary() {
    let mut stats = Stats::default();
    stats.failure(Failure::Handshake(Handshake::Transport(Transport::Timeout)));
    let reason = "sampler upgrade 0 failed: Handshake(Transport(Timeout))";
    let mut summary = json!({
        "invalid": true,
        "status": "INVALID setup",
        "invalid_reason": reason,
    });
    stats.write(Duration::ZERO, [1], None, &mut summary);
    assert_eq!(summary["invalid"], true);
    assert_eq!(summary["status"], "INVALID setup");
    assert_eq!(summary["invalid_reason"], reason);
    assert_eq!(summary["elapsed_s"], 0.0);
    assert_eq!(summary["successes"], 0);
    assert_eq!(summary.get("successes_per_s"), Some(&Value::Null));
    assert_eq!(summary["unintended_handshake_errors"], 1);
}

#[test]
fn close_4029_is_intended() {
    assert_eq!(
        classify(&Failure::Close {
            code: Some(4029),
            admission: None
        }),
        (Class::IntendedRefusal, "close_4029")
    );
}

#[test]
fn reconnect_failures_distinguish_socket_limits_http_and_transport() {
    let mut stats = Stats::default();
    for (status, body) in [
        (503, r#"{"error":"socket_limit"}"#),
        (503, r#"{"error":"shutting_down"}"#),
        (503, r#"{"error":"unknown"}"#),
        (401, "{}"),
        (500, "{}"),
        (404, "{}"),
    ] {
        let response = Response::builder()
            .status(status)
            .body(Some(body.as_bytes().to_vec()))
            .unwrap();
        stats.failure(Failure::Handshake(Handshake::from_error(Error::Http(
            Box::new(response),
        ))));
    }
    for kind in [
        io::ErrorKind::ConnectionRefused,
        io::ErrorKind::ConnectionReset,
        io::ErrorKind::TimedOut,
    ] {
        stats.failure(Failure::Handshake(Handshake::from_error(Error::Io(
            kind.into(),
        ))));
    }
    for code in [Some(4029), Some(1011), Some(4008), None] {
        stats.failure(Failure::Close {
            code,
            admission: None,
        });
    }
    stats.failure(Failure::SubscriptionError);
    stats.failure(Failure::Transport(Transport::TcpReset));
    let mut summary = json!({});
    stats.write(Duration::from_secs(1), [1, 2, 2], None, &mut summary);
    assert_eq!(summary["handshake_errors"], 9);
    assert_eq!(
        summary["handshake_errors_by_class"],
        json!({
            "http_503_socket_limit": 1, "http_5xx": 3, "http_401": 1, "http_other": 1,
            "tcp_refused": 1, "tcp_reset": 1, "connect_timeout": 1,
        })
    );
    assert_eq!(
        summary["intended_refusals"],
        json!({"total": 2, "http_503_socket_limit": 1, "close_4029": 1})
    );
    assert_eq!(summary["unintended_handshake_errors"], 8);
    assert_eq!(
        summary["outcome_classes"],
        json!({
            "known_overload": {"total": 4, "by_subclass": {
                "http_503_shutting_down": 1, "pre_upgrade_tcp_refused": 1,
                "pre_upgrade_tcp_reset": 1, "pre_upgrade_timeout": 1,
            }},
            "intended_refusal": {"total": 2, "by_subclass": {
                "http_503_socket_limit": 1, "close_4029": 1,
            }},
            "unexplained_abnormal": {"total": 9, "by_subclass": {
                "http_503_unattributed": 1, "http_other": 3,
                "close_1011_unmatched": 1, "close_other_code": 1, "close_without_code": 1,
                "subscribe_error_reply": 1, "post_upgrade_tcp_reset": 1,
            }},
        })
    );
    assert_eq!(summary["failed_outcomes"], 15);
    assert_eq!(summary["subscription_errors"], 1);
    assert_eq!(summary["attempts_histogram"], json!({"1": 1, "2": 2}));
    assert_eq!(summary["max_attempts"], 2);
}
