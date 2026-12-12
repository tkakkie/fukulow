#![cfg(test)]

use std::{ffi::OsStr, os::unix::ffi::OsStrExt, process::Command};

#[allow(dead_code, unused_imports)]
#[path = "support/pools.rs"]
mod test_support;

const INVALID_UTF8: &[u8] = b"secret-config-test-only\xff";

fn server_command() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_fukulow-server"));
    command
        .env_clear()
        .env("FUKULOW_SETUP_TOKEN", "secret-setup-value");
    command
}

#[track_caller]
fn startup_stderr(command: &mut Command) -> String {
    let output = command.output().unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    String::from_utf8(output.stderr).unwrap()
}

#[track_caller]
fn assert_config_error(command: &mut Command, diagnostic: &str) {
    assert_eq!(startup_stderr(command), format!("Error: {diagnostic:?}\n"));
}

fn run_startup_cases<T: Send>(cases: impl IntoIterator<Item = T>, run: impl Fn(T) + Sync) {
    std::thread::scope(|scope| {
        for case in cases {
            let run = &run;
            scope.spawn(move || run(case));
        }
    });
}

#[test]
fn startup_defaults_attachments_off_and_only_accepts_disabled_or_fs() {
    let unused_dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    for mode in [None, Some("disabled")] {
        let mut command = server_command();
        command.env("FUKULOW_ATTACHMENTS_DIR", &unused_dir);
        if let Some(mode) = mode {
            command.env("FUKULOW_ATTACHMENTS", mode);
        }
        assert!(startup_stderr(&mut command).contains("DATABASE_URL is missing"));
        assert!(!unused_dir.exists());
    }
    for invalid in [OsStr::new("s3"), OsStr::new(""), OsStr::new("FS")] {
        assert_config_error(
            server_command().env("FUKULOW_ATTACHMENTS", invalid),
            "FUKULOW_ATTACHMENTS must be disabled or fs",
        );
    }
    assert_config_error(
        server_command().env("FUKULOW_ATTACHMENTS", OsStr::from_bytes(INVALID_UTF8)),
        "FUKULOW_ATTACHMENTS must be valid UTF-8; set it as UTF-8 text or unset it",
    );
    assert_config_error(
        server_command()
            .env("FUKULOW_ATTACHMENTS", "fs")
            .env("FUKULOW_ATTACHMENTS_DIR", &unused_dir),
        "FUKULOW_ATTACHMENTS_DIR must name an existing private directory",
    );
}

#[test]
fn startup_requires_a_private_attachment_directory() {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

    let directory = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&directory)
        .unwrap();
    let mut command = server_command();
    command
        .env("FUKULOW_ATTACHMENTS", "fs")
        .env("FUKULOW_ATTACHMENTS_DIR", &directory);
    let private = startup_stderr(&mut command);
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o750)).unwrap();
    let shared = startup_stderr(&mut command);
    std::fs::remove_dir_all(&directory).unwrap();
    assert!(private.contains("DATABASE_URL is missing"));
    assert!(shared.contains(
        "FUKULOW_ATTACHMENTS_DIR is unusable. The directory must grant no permissions to group or other users"
    ));
}

#[test]
fn enabled_attachment_upload_caps_validate_before_database_access() {
    let directory = std::env::temp_dir();
    for (setting, value, max) in [
        ("FUKULOW_ATTACHMENT_FILE_BYTES", "94371841", "94371840"),
        ("FUKULOW_ATTACHMENT_MEMBER_CONCURRENT", "0", "32"),
        ("FUKULOW_ATTACHMENT_PROCESS_PER_MINUTE", "invalid", "4000"),
    ] {
        assert_config_error(
            server_command()
                .env("FUKULOW_ATTACHMENTS", "fs")
                .env("FUKULOW_ATTACHMENTS_DIR", &directory)
                .env(setting, value),
            &format!("{setting} must be an integer in 1..={max}"),
        );
    }
    assert!(
        startup_stderr(
            server_command()
                .env("FUKULOW_ATTACHMENTS", "disabled")
                .env("FUKULOW_ATTACHMENT_FILE_BYTES", "invalid"),
        )
        .contains("DATABASE_URL is missing")
    );
}

#[test]
fn enabled_attachment_download_caps_validate_before_database_access() {
    for (setting, value, max) in [
        ("FUKULOW_DOWNLOAD_MEMBER_CONCURRENT", "0", 32),
        ("FUKULOW_DOWNLOAD_PROCESS_CONCURRENT", "129", 128),
        ("FUKULOW_DOWNLOAD_DEADLINE_SECONDS", "301", 300),
        ("FUKULOW_DOWNLOAD_CLASS_B_MONTHLY", "3000001", 3_000_000),
    ] {
        assert_config_error(
            server_command()
                .env("FUKULOW_ATTACHMENTS", "fs")
                .env("FUKULOW_ATTACHMENTS_DIR", std::env::temp_dir())
                .env(setting, value),
            &format!("{setting} must be an integer in 1..={max}"),
        );
    }
    assert!(
        startup_stderr(
            server_command()
                .env("FUKULOW_ATTACHMENTS", "disabled")
                .env("FUKULOW_DOWNLOAD_DEADLINE_SECONDS", "invalid"),
        )
        .contains("DATABASE_URL is missing")
    );
}

#[test]
fn startup_rejects_invalid_measurement_send_buffers_before_database_access() {
    run_startup_cases(
        ["", "0", "-1", "+1", "1.5", "2147483648", "secret-buffer"],
        |invalid| {
            assert_config_error(
                server_command().env("FUKULOW_MEASUREMENT_SNDBUF", invalid),
                "FUKULOW_MEASUREMENT_SNDBUF must be an integer from 1 to 2147483647",
            );
        },
    );
}

#[test]
fn startup_enables_server_timing_only_for_on() {
    const SETTING: &str = "FUKULOW_MEASUREMENT_SERVER_TIMING";
    for value in ["", "off", "ON", "on ", "secret-timing-option"] {
        assert_config_error(
            server_command().env(SETTING, value),
            "FUKULOW_MEASUREMENT_SERVER_TIMING must be on or unset",
        );
    }
    let mut off = server_command();
    off.env("DATABASE_URL", "invalid-test-url");
    let mut on = server_command();
    on.env("DATABASE_URL", "invalid-test-url")
        .env(SETTING, "on");
    let off = startup_stderr(&mut off);
    let on = startup_stderr(&mut on);
    assert!(off.contains("DATABASE_URL"));
    let warnings: Vec<_> = on
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|event| event["fields"]["event"] == "measurement_server_timing_enabled")
        .collect();
    assert_eq!(warnings.len(), 1);
    assert_eq!(warnings[0]["target"], "fukulow");
    assert_eq!(warnings[0]["level"], "WARN");
    assert_eq!(on.lines().last(), off.lines().last());
    assert!(!off.contains("measurement_server_timing_enabled"));
}

#[test]
fn measured_server_requires_a_new_dedicated_trace_file_in_both_modes() {
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir(&dir).unwrap();
    let cases = ["0", "1"]
        .into_iter()
        .flat_map(|switch| [(switch, false), (switch, true)]);
    run_startup_cases(cases, |(switch, with_existing_file)| {
        let mut server = server_command();
        server
            .env("FUKULOW_REVOCATION_MEASUREMENT", "1")
            .env("FUKULOW_REVOCATION_TRACE_EVENTS", switch);
        let existing = dir.join(switch);
        if with_existing_file {
            std::fs::write(&existing, "existing logs").unwrap();
            server.env("FUKULOW_REVOCATION_TRACE_PATH", &existing);
        }
        let stderr = startup_stderr(&mut server);
        assert!(stderr.contains("FUKULOW_REVOCATION_TRACE_PATH"), "{stderr}");
        assert!(
            stderr.contains("set it to a new file in a writable directory"),
            "{stderr}"
        );
        assert!(!stderr.contains("DATABASE_URL"), "{stderr}");
        if with_existing_file {
            assert!(!stderr.contains(existing.to_str().unwrap()), "{stderr}");
            assert_eq!(std::fs::read_to_string(&existing).unwrap(), "existing logs");
        }
    });
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn startup_panics_never_echo_payloads_or_secrets() {
    const CHILD: &str = "FUKULOW_TEST_STARTUP_PANIC_CHILD";
    if std::env::var_os(CHILD).is_some() {
        fukulow_server::observability::init().unwrap();
        panic!("postgres://user:secret-startup-password@localhost/db");
    }
    let output = Command::new(std::env::current_exe().unwrap())
        .env_clear()
        .env(CHILD, "1")
        .env("RUST_BACKTRACE", "full")
        .args(["--exact", "startup_panics_never_echo_payloads_or_secrets"])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8(output.stderr).unwrap();
    let event: serde_json::Value = serde_json::from_str(stderr.trim()).unwrap();
    assert_eq!(
        event,
        serde_json::json!({"level":"ERROR", "target":"fukulow", "fields":{"event":"panic"}})
    );
}

#[sqlx::test(migrations = false)]
async fn migrate_command_preserves_missing_role_instruction_and_suppresses_database_errors(
    pool: sqlx::PgPool,
) {
    use sqlx::ConnectOptions;
    // Shadow only this database's catalog lookup, without changing cluster-global
    // roles used by parallel tests. The executable still performs the real query.
    sqlx::raw_sql("CREATE VIEW public.pg_roles AS SELECT NULL::name AS rolname WHERE false")
        .execute(&pool)
        .await
        .unwrap();
    let mut database_url = pool.connect_options().to_url_lossy();
    database_url
        .query_pairs_mut()
        .append_pair("options", "-c search_path=public,pg_catalog");
    let run = || {
        startup_stderr(
            Command::new(env!("CARGO_BIN_EXE_fukulow-server"))
                .env_clear()
                .arg("migrate")
                .env("DATABASE_URL", database_url.as_str()),
        )
    };
    assert_eq!(
        run().trim(),
        "Error: \"Database role fukulow_app is missing; run `migrate roles` first\""
    );
    let history: Option<String> =
        sqlx::query_scalar("SELECT to_regclass('public._sqlx_migrations')::text")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(history.is_none());

    // Drive each production conversion, including SQLx's wrapped migration error.
    for (setup, operation) in [
        (
            "DROP VIEW public.pg_roles; CREATE FUNCTION public.fail_roles() RETURNS name LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'secret-role-query-payload'; END $$; CREATE VIEW public.pg_roles AS SELECT public.fail_roles() AS rolname",
            "migrate_role_lookup",
        ),
        (
            "DROP VIEW public.pg_roles; CREATE VIEW public.pg_roles AS SELECT 'fukulow_app'::name AS rolname; CREATE TABLE public.organizations (secret_migration_column text)",
            "migrate",
        ),
        ("DROP TABLE public.organizations", "migrate_grants"),
    ] {
        sqlx::raw_sql(setup).execute(&pool).await.unwrap();
        if operation == "migrate_grants" {
            fukulow_server::database::migrate(&pool).await.unwrap();
            // Fail grants even when another test has already created the role.
            sqlx::raw_sql("CREATE FUNCTION public.fail_grants() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'secret-grants-payload'; END $$; CREATE EVENT TRIGGER fail_grants ON ddl_command_start WHEN TAG IN ('REVOKE') EXECUTE FUNCTION public.fail_grants()")
                .execute(&pool).await.unwrap();
        }
        let stderr = run();
        assert_eq!(
            stderr.lines().count(),
            2,
            "one event and one fixed diagnostic"
        );
        let mut lines = stderr.lines();
        let event: serde_json::Value = serde_json::from_str(lines.next().unwrap()).unwrap();
        assert_eq!(
            event["fields"],
            serde_json::json!({"event":"database_failure", "kind":"database"}),
        );
        assert_eq!(
            event["span"],
            serde_json::json!({"name":"database", "operation":operation}),
        );
        assert_eq!(
            lines.next(),
            Some("Error: \"Database migration failed (diagnostics suppressed)\"")
        );
        assert_eq!(lines.next(), None, "exactly one database_failure event");
        for forbidden in [
            "secret-",
            "secret_",
            "postgres://",
            "fukulow_app",
            "ERROR:",
            "STATEMENT:",
        ] {
            assert!(!stderr.contains(forbidden), "{stderr}");
        }
    }
}

#[test]
fn startup_database_diagnostics_never_echo_sensitive_inputs() {
    run_startup_cases(
        [vec![], vec!["migrate"], vec!["migrate", "roles"]],
        |args| {
            let error = startup_stderr(
                Command::new(env!("CARGO_BIN_EXE_fukulow-server"))
                    .env_clear()
                    .args(args)
                    .env("DATABASE_URL", "postgres://user:secret-startup-password@localhost/db?sslmode=secret-invalid-mode")
                    .env("FUKULOW_SETUP_TOKEN", "secret-setup-value")
                    .env("POSTGRES_APP_PASSWORD", "secret-role-value"),
            );
            assert!(!error.contains("secret-"), "{error}");
            assert!(error.contains("database_failure"), "{error}");
            assert!(error.contains("Database connection failed (diagnostics suppressed); check DATABASE_URL syntax, credentials and PostgreSQL availability"), "{error}");
        },
    );

    let error = startup_stderr(
        server_command()
            .env("DATABASE_URL", "postgres://localhost/unused")
            .env(
                "FUKULOW_RECEIPT_PURGE_DATABASE_URL",
                "postgres://user:secret-purge-password@localhost/db?sslmode=secret-invalid-mode",
            ),
    );
    assert!(error.contains("check FUKULOW_RECEIPT_PURGE_DATABASE_URL syntax, credentials and PostgreSQL availability"), "{error}");
    assert!(!error.contains("secret-"), "{error}");

    assert_config_error(
        server_command().env(
            "DATABASE_URL",
            "https://user:secret-startup-password@localhost/db",
        ),
        "DATABASE_URL is invalid: set a postgres:// or postgresql:// connection URL",
    );
}

#[test]
fn roles_command_requires_password_before_connecting_and_rejects_unknown_commands() {
    run_startup_cases(
        [
            None,
            Some(OsStr::new("")),
            Some(OsStr::from_bytes(INVALID_UTF8)),
        ],
        |password| {
            let mut command = Command::new(env!("CARGO_BIN_EXE_fukulow-server"));
            command.env_clear().args(["migrate", "roles"]);
            if let Some(password) = password {
                command.env("POSTGRES_APP_PASSWORD", password);
            }
            let problem = if password.is_none() {
                "missing"
            } else {
                "invalid"
            };
            assert_config_error(
                &mut command,
                &format!(
                    "POSTGRES_APP_PASSWORD is {problem}: set it to a nonempty UTF-8 app database password"
                ),
            );
        },
    );
    run_startup_cases(
        [
            vec!["unknown"],
            vec!["migrate", "unknown"],
            vec!["migrate", "roles", "unknown"],
        ],
        |args| {
            let stderr = startup_stderr(
                Command::new(env!("CARGO_BIN_EXE_fukulow-server"))
                    .env_clear()
                    .args(args),
            );
            assert!(stderr.contains("Usage:"));
        },
    );
}

#[test]
fn startup_requires_setup_token_regardless_of_cookie_security() {
    for cookie_secure in [None, Some("true"), Some("false")] {
        let setup_tokens = [
            None,
            Some(""),
            Some(" \t\n"),
            Some("\u{2003}"),
            Some("setup-token-local-test-only"),
            Some(" setup-token-local-test-only\t"),
            Some("setup-token-test-only"),
            Some(" custom-setup-token-test-only "),
        ];
        run_startup_cases(setup_tokens, |setup_token| {
            let mut command = Command::new(env!("CARGO_BIN_EXE_fukulow-server"));
            command.env_clear().env("DATABASE_URL", "invalid-test-url");
            if let Some(value) = cookie_secure {
                command.env("FUKULOW_COOKIE_SECURE", value);
            }
            if cookie_secure == Some("false") {
                command.env("FUKULOW_HTTP_TRIAL", "true");
            }
            if let Some(value) = setup_token {
                command.env("FUKULOW_SETUP_TOKEN", value);
            }
            let error = startup_stderr(&mut command);
            if matches!(
                setup_token,
                Some("setup-token-test-only" | " custom-setup-token-test-only ")
            ) {
                assert!(!error.contains("FUKULOW_SETUP_TOKEN"), "{error}");
                assert!(!error.is_empty());
            } else {
                let problem = if setup_token.is_none() {
                    "missing"
                } else {
                    "invalid"
                };
                assert_eq!(
                    error,
                    format!(
                        "Error: \"FUKULOW_SETUP_TOKEN is {problem}: run `fukulow-server init` for Compose or set a private, random, nonblank UTF-8 token\"\n"
                    )
                );
            }
            assert!(!error.contains("setup-token-test-only"));
            assert!(!error.contains("setup-token-local-test-only"));
            assert!(!error.contains("custom-setup-token-test-only"));
        });
    }
}

#[test]
fn startup_names_invalid_configuration_without_echoing_values() {
    for args in [
        vec![],
        vec!["migrate"],
        vec!["migrate", "roles"],
        vec!["rotate-history-generation", "--all"],
    ] {
        let values = [
            None,
            Some(OsStr::new("")),
            Some(OsStr::new(" \t")),
            Some(OsStr::from_bytes(INVALID_UTF8)),
        ];
        run_startup_cases(values, |invalid| {
            let mut command = server_command();
            command
                .args(&args)
                .env("POSTGRES_APP_PASSWORD", "secret-role-test-only");
            if let Some(value) = invalid {
                command.env("DATABASE_URL", value);
            }
            let problem = if invalid.is_none() {
                "missing"
            } else {
                "invalid"
            };
            assert_config_error(
                &mut command,
                &format!(
                    "DATABASE_URL is {problem}: set a PostgreSQL connection URL in UTF-8 or run `fukulow-server init` for Compose"
                ),
            );
        });
    }

    let names = [
        "FUKULOW_ADDR",
        "FUKULOW_WS_ALLOWED_ORIGINS",
        "FUKULOW_TRUSTED_PROXIES",
        "FUKULOW_CLIENT_IP_HEADER",
        "FUKULOW_SEND_BURST",
        "FUKULOW_SEND_REFILL_PER_SECOND",
        "FUKULOW_REACTION_BURST",
        "FUKULOW_REACTION_REFILL_PER_SECOND",
        "FUKULOW_ALLOWED_HOST",
        "FUKULOW_SEARCH_ENGINE",
        "FUKULOW_DB_MAX_CONNECTIONS",
        "FUKULOW_DB_ACQUIRE_TIMEOUT_MS",
        "FUKULOW_DB_SEND_CONNECTIONS",
        "FUKULOW_DB_SEND_PREFLIGHT_CONNECTIONS",
        "FUKULOW_CHANNEL_LIST_CONCURRENCY",
        "FUKULOW_MEASUREMENT_SNDBUF",
        "FUKULOW_MEASUREMENT_SERVER_TIMING",
        "FUKULOW_RECEIPT_PURGE_DATABASE_URL",
    ];
    run_startup_cases(names, |name| {
        assert_config_error(
            server_command()
                .env("DATABASE_URL", "postgres://localhost/unused")
                .env(name, OsStr::from_bytes(INVALID_UTF8)),
            &format!("{name} must be valid UTF-8; set it as UTF-8 text or unset it"),
        );
    });
    let diagnostics = [
        (
            "FUKULOW_SETUP_TOKEN",
            "FUKULOW_SETUP_TOKEN is invalid: run `fukulow-server init` for Compose or set a private, random, nonblank UTF-8 token",
        ),
        (
            "FUKULOW_COOKIE_SECURE",
            "FUKULOW_COOKIE_SECURE must be true or false",
        ),
    ];
    run_startup_cases(diagnostics, |(name, diagnostic)| {
        assert_config_error(
            server_command()
                .env("DATABASE_URL", "test-only-invalid-url")
                .env(name, OsStr::from_bytes(INVALID_UTF8)),
            diagnostic,
        );
    });
    assert_config_error(
        server_command()
            .arg("probe")
            .env("FUKULOW_ADDR", "secret-config-test-only:invalid-port"),
        "Readiness probe failed; check FUKULOW_ADDR (host:port) and that the app is ready",
    );
}

#[test]
fn startup_rejects_invalid_runtime_and_measurement_options() {
    run_startup_cases(
        [
            ("TOKIO_WORKER_THREADS", "0"),
            ("TOKIO_WORKER_THREADS", "1025"),
            ("TOKIO_WORKER_THREADS", "secret-thread-count"),
            ("FUKULOW_REVOCATION_MEASUREMENT", "01"),
            ("FUKULOW_RECEIPT_PURGE_MEASUREMENT", "true"),
            ("FUKULOW_REVOCATION_TRACE_EVENTS", "00"),
        ],
        |(name, value)| {
            for invalid in [OsStr::new(value), OsStr::from_bytes(INVALID_UTF8)] {
                let mut command = server_command();
                if name == "FUKULOW_REVOCATION_TRACE_EVENTS" {
                    command.env("FUKULOW_REVOCATION_MEASUREMENT", "1");
                }
                let stderr = startup_stderr(command.env(name, invalid));
                let fix = if name == "TOKIO_WORKER_THREADS" {
                    "must be an integer in 1..=1024; set it to a worker count or unset it"
                } else {
                    "must be 0 or 1; correct it or unset it"
                };
                assert!(stderr.contains(&format!("{name} {fix}")), "{stderr}");
                assert!(!stderr.contains("secret-"), "{stderr}");
                assert!(!stderr.contains("\"event\":\"panic\""), "{stderr}");
            }
        },
    );
}

#[test]
fn startup_rejects_invalid_limit_and_search_overrides() {
    for (name, fix) in [
        ("FUKULOW_SEND_BURST", "must be an integer from 1 to 1000000"),
        (
            "FUKULOW_SEND_REFILL_PER_SECOND",
            "must be an integer from 1 to 1000000",
        ),
        (
            "FUKULOW_REACTION_BURST",
            "must be an integer from 1 to 1000000",
        ),
        (
            "FUKULOW_REACTION_REFILL_PER_SECOND",
            "must be an integer from 1 to 1000000",
        ),
        ("FUKULOW_SEARCH_ENGINE", "must be disabled or d3r"),
    ] {
        assert_config_error(
            server_command()
                .env("DATABASE_URL", "invalid-test-url")
                .env(name, "secret-invalid-setting"),
            &format!("{name} {fix}"),
        );
    }
}

#[test]
fn search_terms_reports_measurement_switch_fix_with_exit_code_two() {
    for name in [
        "FUKULOW_REVOCATION_MEASUREMENT",
        "FUKULOW_RECEIPT_PURGE_MEASUREMENT",
    ] {
        for invalid in [
            OsStr::new("secret-invalid-measurement-switch"),
            OsStr::from_bytes(INVALID_UTF8),
        ] {
            let output = server_command()
                .args(["search-terms", "verify", &uuid::Uuid::nil().to_string()])
                .env(name, invalid)
                .output()
                .unwrap();
            let stderr = String::from_utf8(output.stderr).unwrap();
            assert_eq!(output.status.code(), Some(2), "{stderr}");
            assert!(output.stdout.is_empty());
            assert_eq!(
                stderr,
                format!("{name} must be 0 or 1; correct it or unset it\n")
            );
        }
    }
}

#[test]
fn search_terms_reports_database_url_fix_with_exit_code_two() {
    for (url, fix) in [
        (
            None,
            "DATABASE_URL is missing: set a PostgreSQL connection URL",
        ),
        (
            Some("secret-invalid-database-url"),
            "check DATABASE_URL syntax, credentials and PostgreSQL availability",
        ),
    ] {
        let mut command = server_command();
        command.args(["search-terms", "verify", &uuid::Uuid::nil().to_string()]);
        if let Some(url) = url {
            command.env("DATABASE_URL", url);
        }
        let output = command.output().unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(stderr.contains(fix), "{stderr}");
        assert!(!stderr.contains("secret-"), "{stderr}");
    }
}

#[fukulow_test::test]
async fn startup_names_listener_setting_on_bind_failure(pool: sqlx::PgPool) {
    use sqlx::ConnectOptions;
    let test_support::TestPools { admin, app } = test_support::TestPools::new(pool).await;
    drop(admin);
    let database_url = app.connect_options().to_url_lossy();
    assert_config_error(
        server_command()
            .env("DATABASE_URL", database_url.as_str())
            .env("FUKULOW_ADDR", "secret-config-test-only:invalid-port"),
        "Listener bind failed; set FUKULOW_ADDR to a local host and available port",
    );
}

#[fukulow_test::test]
async fn startup_names_receipt_purge_url_for_database_connection_and_role_errors(
    pool: sqlx::PgPool,
) {
    use sqlx::ConnectOptions;

    let test_support::TestPools { admin, app } = test_support::TestPools::new(pool).await;
    let app_url = app.connect_options().to_url_lossy();
    let admin_url = admin.connect_options().to_url_lossy();
    let mut invalid_url = app_url.clone();
    invalid_url.set_path("/secret-invalid-purge-database");
    for (url, diagnostic) in [
        (
            invalid_url,
            "check FUKULOW_RECEIPT_PURGE_DATABASE_URL syntax, credentials and PostgreSQL availability",
        ),
        (
            admin_url,
            "Check FUKULOW_RECEIPT_PURGE_DATABASE_URL: App database role must be a non-superuser",
        ),
    ] {
        let stderr = startup_stderr(
            server_command()
                .env("DATABASE_URL", app_url.as_str())
                .env("FUKULOW_RECEIPT_PURGE_DATABASE_URL", url.as_str()),
        );
        assert!(stderr.contains(diagnostic), "{stderr}");
        assert!(
            !stderr.contains("secret-invalid-purge-database"),
            "{stderr}"
        );
        assert!(!stderr.contains(url.as_str()), "{stderr}");
    }
}

#[fukulow_test::test]
async fn startup_treats_empty_receipt_purge_database_url_as_unset(pool: sqlx::PgPool) {
    use sqlx::ConnectOptions;

    let test_support::TestPools { admin: _, app } = test_support::TestPools::new(pool).await;
    let database_url = app.connect_options().to_url_lossy();
    assert_config_error(
        server_command()
            .env("DATABASE_URL", database_url.as_str())
            .env("FUKULOW_RECEIPT_PURGE_DATABASE_URL", "")
            .env("FUKULOW_ADDR", "secret-config-test-only:invalid-port"),
        "Listener bind failed; set FUKULOW_ADDR to a local host and available port",
    );
}

#[test]
fn startup_rejects_partial_or_invalid_proxy_configuration_before_database_access() {
    let cases = [
        (Some("192.0.2.1"), None, "configure FUKULOW_TRUSTED_PROXIES"),
        (
            None,
            Some("x-forwarded-for"),
            "configure FUKULOW_TRUSTED_PROXIES",
        ),
        (
            Some(""),
            Some("x-forwarded-for"),
            "FUKULOW_TRUSTED_PROXIES must contain",
        ),
        (
            Some("192.0.2.1"),
            Some("bad header"),
            "FUKULOW_CLIENT_IP_HEADER must be",
        ),
        (
            Some("192.0.2.0/33"),
            Some("x-forwarded-for"),
            "FUKULOW_TRUSTED_PROXIES must contain",
        ),
        (
            Some("2001:db8::/129"),
            Some("x-forwarded-for"),
            "FUKULOW_TRUSTED_PROXIES must contain",
        ),
        (
            Some("192.0.2.0/+24"),
            Some("x-forwarded-for"),
            "FUKULOW_TRUSTED_PROXIES must contain",
        ),
        (
            Some("192.0.2.0/024"),
            Some("x-forwarded-for"),
            "FUKULOW_TRUSTED_PROXIES must contain",
        ),
    ];
    run_startup_cases(cases, |(peers, header, expected)| {
        let mut command = Command::new(env!("CARGO_BIN_EXE_fukulow-server"));
        command
            .env_clear()
            .env("DATABASE_URL", "invalid-test-url")
            .env("FUKULOW_SETUP_TOKEN", "setup-token-test-only")
            .env_remove("FUKULOW_TRUSTED_PROXIES")
            .env_remove("FUKULOW_CLIENT_IP_HEADER");
        if let Some(peers) = peers {
            command.env("FUKULOW_TRUSTED_PROXIES", peers);
        }
        if let Some(header) = header {
            command.env("FUKULOW_CLIENT_IP_HEADER", header);
        }
        let error = startup_stderr(&mut command);
        assert!(error.contains(expected), "{error}");
    });
}

#[test]
fn startup_rejects_invalid_allowed_host_before_database_access() {
    let hosts = [
        "",
        "*",
        "https://chat.example",
        "chat.example/",
        "a.example,b.example",
        "user@chat.example",
        "chat.example:",
        "chat.example:65536",
        "[not-ip]:443",
    ];
    run_startup_cases(hosts, |host| {
        let error = startup_stderr(
            Command::new(env!("CARGO_BIN_EXE_fukulow-server"))
                .env_clear()
                .env("DATABASE_URL", "invalid-test-url")
                .env("FUKULOW_SETUP_TOKEN", "setup-token-test-only")
                .env("FUKULOW_ALLOWED_HOST", host),
        );
        assert!(
            error.contains("FUKULOW_ALLOWED_HOST must be one hostname or IP"),
            "{error}"
        );
    });
}

#[test]
fn startup_rejects_invalid_websocket_origins_before_database_access() {
    let cases = [
        "",
        "*",
        "https://chat.example/path",
        "https://chat.example:99999",
    ];
    run_startup_cases(cases, |origins| {
        let stderr = startup_stderr(
            Command::new(env!("CARGO_BIN_EXE_fukulow-server"))
                .env_clear()
                .env("DATABASE_URL", "invalid-test-url")
                .env("FUKULOW_SETUP_TOKEN", "setup-token-test-only")
                .env("FUKULOW_WS_ALLOWED_ORIGINS", origins),
        );
        assert!(stderr.contains("FUKULOW_WS_ALLOWED_ORIGINS"));
    });
}

#[test]
fn startup_accepts_only_off_or_fifo_for_send_group_commit() {
    for (value, expected) in [
        (None, "DATABASE_URL is invalid"),
        (Some("off"), "DATABASE_URL is invalid"),
        (Some("fifo"), "DATABASE_URL is invalid"),
        (Some(""), "FUKULOW_SEND_GROUP_COMMIT must be off or fifo"),
        (Some("on"), "FUKULOW_SEND_GROUP_COMMIT must be off or fifo"),
    ] {
        let mut command = Command::new(env!("CARGO_BIN_EXE_fukulow-server"));
        command
            .env_clear()
            .env("DATABASE_URL", "https://localhost/unused")
            .env("FUKULOW_SETUP_TOKEN", "setup-token-test-only");
        if let Some(value) = value {
            command.env("FUKULOW_SEND_GROUP_COMMIT", value);
        }
        let stderr = startup_stderr(&mut command);
        assert!(stderr.contains(expected), "{stderr}");
    }
}

#[test]
fn startup_rejects_invalid_pool_configuration_before_database_access() {
    for (name, values) in [
        (
            "FUKULOW_DB_MAX_CONNECTIONS",
            vec![
                "",
                "0",
                "1",
                "2",
                "-1",
                "3.5",
                "101",
                "4294967295",
                "4294967296",
                "invalid",
            ],
        ),
        (
            "FUKULOW_DB_ACQUIRE_TIMEOUT_MS",
            vec![
                "",
                "0",
                "-1",
                "1.5",
                "5001",
                "18446744073709551616",
                "invalid",
            ],
        ),
        (
            "FUKULOW_DB_SEND_CONNECTIONS",
            vec!["", "0", "-1", "9", "invalid"],
        ),
        (
            "FUKULOW_DB_SEND_PREFLIGHT_CONNECTIONS",
            vec!["", "0", "-1", "9", "invalid"],
        ),
        (
            "FUKULOW_CHANNEL_LIST_CONCURRENCY",
            vec!["", "0", "-1", "13", "invalid"],
        ),
    ] {
        run_startup_cases(values, |value| {
            let error = startup_stderr(
                Command::new(env!("CARGO_BIN_EXE_fukulow-server"))
                    .env_clear()
                    .env("FUKULOW_SETUP_TOKEN", "setup-token-test-only")
                    .env("DATABASE_URL", "invalid-test-url")
                    .env(name, value),
            );
            assert!(error.contains(name), "{error}");
            assert!(!error.contains("panicked"), "{error}");
        });
    }
    for (send, preflight) in [("2", "1"), ("8", "1"), ("1", "8")] {
        assert_config_error(
            server_command()
                .env("DATABASE_URL", "invalid-test-url")
                .env("FUKULOW_DB_MAX_CONNECTIONS", "3")
                .env("FUKULOW_DB_SEND_CONNECTIONS", send)
                .env("FUKULOW_DB_SEND_PREFLIGHT_CONNECTIONS", preflight),
            "FUKULOW_DB_MAX_CONNECTIONS must leave at least one general connection; raise it or lower FUKULOW_DB_SEND_CONNECTIONS or FUKULOW_DB_SEND_PREFLIGHT_CONNECTIONS",
        );
    }
}

#[fukulow_test::test]
async fn startup_requires_search_writer_parity_before_binding_even_when_search_is_disabled(
    pool: sqlx::PgPool,
) {
    use sqlx::ConnectOptions;
    let test_support::TestPools { admin, app } = test_support::TestPools::new(pool).await;
    let database_url = app.connect_options().to_url_lossy();
    for broken_terms in [
        "CREATE OR REPLACE FUNCTION public.fukulow_search_terms(body text) RETURNS SETOF text
         LANGUAGE sql IMMUTABLE STRICT BEGIN ATOMIC SELECT body WHERE false; END;",
        "CREATE OR REPLACE FUNCTION public.fukulow_search_terms(body text) RETURNS SETOF text
         LANGUAGE plpgsql IMMUTABLE STRICT AS $$ BEGIN RAISE EXCEPTION 'secret parity query diagnostic'; END $$;",
    ] {
        sqlx::raw_sql(broken_terms).execute(&admin).await.unwrap();
        for engine in ["disabled", "d3r"] {
            assert_config_error(
                server_command()
                    .env("DATABASE_URL", database_url.as_str())
                    .env("FUKULOW_SEARCH_ENGINE", engine)
                    .env("FUKULOW_ADDR", "invalid-bind-address"),
                "incompatible Search database",
            );
        }
    }
}

#[sqlx::test(migrations = false)]
async fn startup_rejects_non_utf8_with_fixed_error(pool: sqlx::PgPool) {
    use sqlx::ConnectOptions;

    let database = format!("search_encoding_{}", uuid::Uuid::new_v4().simple());
    sqlx::query(&format!(
        "CREATE DATABASE {database} TEMPLATE template0 ENCODING 'LATIN1' LOCALE 'C'"
    ))
    .execute(&pool)
    .await
    .unwrap();
    let database_url = (*pool.connect_options())
        .clone()
        .database(&database)
        .to_url_lossy();
    let output = server_command()
        .env("DATABASE_URL", database_url.as_str())
        .env("FUKULOW_SEARCH_ENGINE", "disabled")
        .env("FUKULOW_ADDR", "invalid-bind-address")
        .output();
    sqlx::query(&format!("DROP DATABASE {database}"))
        .execute(&pool)
        .await
        .unwrap();

    let output = output.unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert_eq!(
        String::from_utf8(output.stderr).unwrap(),
        "Error: \"incompatible Search database\"\n"
    );
}
