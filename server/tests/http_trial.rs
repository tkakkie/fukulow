#![cfg(test)]

use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use fukulow_server::{AllowedHost, AppState, ServeOptions, app, database::PoolConfig};
use std::{ffi::OsStr, os::unix::ffi::OsStrExt, process::Command};
use tower::ServiceExt;

fn run_startup(settings: &[(&str, &OsStr)]) -> String {
    let output = Command::new(env!("CARGO_BIN_EXE_fukulow-server"))
        .env_clear()
        .env("FUKULOW_SETUP_TOKEN", "secret-trial-setup-token")
        .env("DATABASE_URL", "secret-invalid-database-url")
        .envs(settings.iter().copied())
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(!stderr.contains("secret-"));
    stderr
}

fn run_trial(overrides: &[(&str, &OsStr)]) -> String {
    run_startup(
        &[
            &[
                ("FUKULOW_COOKIE_SECURE", OsStr::new("false")),
                ("FUKULOW_HTTP_TRIAL", OsStr::new("true")),
            ][..],
            overrides,
        ]
        .concat(),
    )
}

#[test]
fn startup_requires_explicit_opt_in_for_non_secure_cookies() {
    let insecure = ("FUKULOW_COOKIE_SECURE", OsStr::new("false"));
    for settings in [
        vec![insecure],
        vec![insecure, ("FUKULOW_HTTP_TRIAL", "false".as_ref())],
    ] {
        assert_eq!(
            run_startup(&settings),
            "Error: \"FUKULOW_COOKIE_SECURE=false requires FUKULOW_HTTP_TRIAL=true for local HTTP; set FUKULOW_COOKIE_SECURE=true for HTTPS\"\n"
        );
    }
    for invalid in [
        OsStr::new(""),
        OsStr::new("secret-invalid-opt-in"),
        OsStr::from_bytes(b"\xff"),
    ] {
        assert_eq!(
            run_startup(&[insecure, ("FUKULOW_HTTP_TRIAL", invalid)]),
            "Error: \"FUKULOW_HTTP_TRIAL must be true or false\"\n"
        );
    }
}

#[test]
fn startup_refuses_trial_with_secure_cookies_or_proxy_trust() {
    let opt_in = ("FUKULOW_HTTP_TRIAL", OsStr::new("true"));
    for settings in [
        vec![opt_in],
        vec![opt_in, ("FUKULOW_COOKIE_SECURE", "true".as_ref())],
    ] {
        assert_eq!(
            run_startup(&settings),
            "Error: \"FUKULOW_HTTP_TRIAL conflicts with Secure cookies; unset FUKULOW_HTTP_TRIAL for HTTPS or select only the local trial overlay\"\n"
        );
    }
    let insecure = ("FUKULOW_COOKIE_SECURE", OsStr::new("false"));
    let peers = ("FUKULOW_TRUSTED_PROXIES", OsStr::new("172.30.94.2"));
    let header = ("FUKULOW_CLIENT_IP_HEADER", OsStr::new("x-forwarded-for"));
    for settings in [
        &[opt_in, insecure, peers][..],
        &[opt_in, insecure, header][..],
        &[opt_in, insecure, peers, header][..],
    ] {
        assert_eq!(
            run_startup(settings),
            "Error: \"FUKULOW_HTTP_TRIAL requires no proxy trust; unset FUKULOW_TRUSTED_PROXIES and FUKULOW_CLIENT_IP_HEADER for local HTTP\"\n"
        );
    }
}

#[test]
fn trial_requires_loopback_configuration() {
    let bind = |addr| ("FUKULOW_ADDR", OsStr::new(addr));
    let published = |value| ("FUKULOW_HTTP_TRIAL_LOOPBACK_PUBLISH", OsStr::new(value));
    for overrides in [
        &[][..],
        &[bind("0.0.0.0:8080"), published("false")],
        &[bind("192.0.2.1:8080")],
        &[bind("192.0.2.1:8080"), published("true")],
        &[bind("[::]:8080"), published("true")],
        &[bind("secret-nonliteral-address:8080")],
    ] {
        assert_eq!(
            run_trial(overrides),
            "Error: \"FUKULOW_ADDR must be a loopback IP and port for FUKULOW_HTTP_TRIAL; use 127.0.0.1:8080 or the loopback-published trial overlay\"\n"
        );
    }
    for invalid in [
        OsStr::new("secret-invalid-publish"),
        OsStr::from_bytes(b"\xff"),
    ] {
        assert_eq!(
            run_trial(&[
                bind("0.0.0.0:8080"),
                ("FUKULOW_HTTP_TRIAL_LOOPBACK_PUBLISH", invalid),
            ]),
            "Error: \"FUKULOW_HTTP_TRIAL_LOOPBACK_PUBLISH must be true or false\"\n"
        );
    }
    for host in ["secret-foreign.example:8080", "localhost.", "192.0.2.1"] {
        assert_eq!(
            run_trial(&[
                bind("127.0.0.1:8080"),
                ("FUKULOW_ALLOWED_HOST", OsStr::new(host)),
            ]),
            "Error: \"FUKULOW_ALLOWED_HOST must be localhost, 127.0.0.1 or [::1] with an optional port for FUKULOW_HTTP_TRIAL; set a loopback Host or unset FUKULOW_ALLOWED_HOST\"\n"
        );
    }
    for origin in ["http://secret-foreign.example", "http://localhost:8080"] {
        assert_eq!(
            run_trial(&[
                bind("127.0.0.1:8080"),
                ("FUKULOW_WS_ALLOWED_ORIGINS", OsStr::new(origin)),
            ]),
            "Error: \"FUKULOW_HTTP_TRIAL requires same-origin WebSockets; unset FUKULOW_WS_ALLOWED_ORIGINS\"\n"
        );
    }
    for (addr, host, loopback_publish) in [
        ("127.0.0.1:8080", "localhost:8080", "false"),
        ("[::1]:8080", "[::1]:8080", "false"),
        ("0.0.0.0:8080", "127.0.0.1:8080", "true"),
    ] {
        let stderr = run_trial(&[
            bind(addr),
            published(loopback_publish),
            ("FUKULOW_ALLOWED_HOST", OsStr::new(host)),
        ]);
        assert!(stderr.contains("check DATABASE_URL"), "{stderr}");
    }
}

#[test]
fn startup_warns_in_local_http_trial_only() {
    for (stderr, trial) in [
        (run_startup(&[]), false),
        (
            run_startup(&[("FUKULOW_COOKIE_SECURE", OsStr::new("true"))]),
            false,
        ),
        (
            run_trial(&[("FUKULOW_ADDR", OsStr::new("127.0.0.1:8080"))]),
            true,
        ),
    ] {
        assert!(stderr.contains("check DATABASE_URL"), "{stderr}");
        let warning = stderr
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .find(|entry| entry["fields"]["event"] == "http_trial");
        if trial {
            let warning = warning.unwrap();
            assert_eq!(warning["level"], "WARN");
            assert_eq!(
                warning["fields"]["message"],
                "Local HTTP trial uses non-Secure cookies. Do not use in production."
            );
        } else {
            assert!(warning.is_none(), "{stderr}");
        }
    }
}

#[tokio::test]
async fn trial_rejects_invalid_request_hosts() {
    let pools = PoolConfig::configured(None, None)
        .unwrap()
        .connect_lazy_split(
            "postgres://unused:unused@127.0.0.1:1/unused"
                .parse()
                .unwrap(),
            None,
        );
    let mut state = AppState::new(pools, "test-only".into(), Default::default());
    state.cookie_secure = false;
    for configured in [None, Some("127.0.0.1:8080")] {
        let allowed_host = configured
            .map(|host| AllowedHost::configured(host).unwrap())
            .unwrap_or_default()
            .for_http_trial()
            .unwrap();
        let app = app(
            state.clone(),
            ServeOptions {
                allowed_host,
                ..Default::default()
            },
        );
        let health = "/api/v1/health";
        for (path, hosts, expected) in [
            (health, &["127.0.0.1:8080"][..], true),
            (
                "http://127.0.0.1:8080/api/v1/health",
                &["127.0.0.1:8080"],
                true,
            ),
            (health, &["LOCALHOST:8080"], configured.is_none()),
            (health, &["[::1]:8080"], configured.is_none()),
            (health, &["127.0.0.1:9090"], configured.is_none()),
            (health, &["external.example:8080"], false),
            (health, &["192.0.2.1:8080"], false),
            (health, &["localhost.external.example"], false),
            (health, &["127.0.0.1@external.example"], false),
            (health, &["localhost:"], false),
            (health, &["[::1]:65536"], false),
            (health, &[], false),
            (health, &["127.0.0.1:8080", "127.0.0.1:8080"], false),
            (
                "http://external.example/api/v1/health",
                &["127.0.0.1:8080"],
                false,
            ),
            (
                "http://localhost:8080/api/v1/health",
                &["127.0.0.1:8080"],
                false,
            ),
            ("/api/v1/session", &["external.example"], false),
            ("/api/v1/orgs/id/ws", &["external.example"], false),
        ] {
            let mut request = Request::builder()
                .uri(path)
                .header("x-forwarded-host", "127.0.0.1:8080")
                .header("x-forwarded-for", "127.0.0.1");
            if path == "/api/v1/session" {
                request = request.method("POST");
            }
            for host in hosts {
                request = request.header(header::HOST, *host);
            }
            let response = app
                .clone()
                .oneshot(request.body(Body::empty()).unwrap())
                .await
                .unwrap();
            if expected {
                assert_eq!(response.status(), StatusCode::OK, "{path} {hosts:?}");
            } else {
                assert_eq!(
                    response.status(),
                    StatusCode::MISDIRECTED_REQUEST,
                    "{path} {hosts:?}"
                );
                assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
                assert!(!response.headers().contains_key(header::SET_COOKIE));
                assert_eq!(
                    to_bytes(response.into_body(), 1024).await.unwrap().as_ref(),
                    br#"{"error":"host_not_allowed"}"#,
                );
            }
        }
    }
}
