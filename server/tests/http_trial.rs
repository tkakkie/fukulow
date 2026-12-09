#![cfg(test)]

use std::{ffi::OsStr, os::unix::ffi::OsStrExt, process::Command};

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
fn startup_warns_in_local_http_trial_only() {
    for (settings, trial) in [
        (&[][..], false),
        (&[("FUKULOW_COOKIE_SECURE", OsStr::new("true"))][..], false),
        (
            &[
                ("FUKULOW_COOKIE_SECURE", OsStr::new("false")),
                ("FUKULOW_HTTP_TRIAL", OsStr::new("true")),
            ][..],
            true,
        ),
    ] {
        let stderr = run_startup(settings);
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
