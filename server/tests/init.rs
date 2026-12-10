#![cfg(test)]

use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
    os::unix::process::ExitStatusExt,
    path::PathBuf,
    process::{Command, Output, Stdio},
};

const BINARY: &str = env!("CARGO_BIN_EXE_fukulow-server");
const PIN: &str =
    "0.1.0-rc.1@sha256:1111111111111111111111111111111111111111111111111111111111111111";
const EXISTS: &str = ".env already exists; review it or run init in a different directory";
const STAGED: &str = ".env.init exists; after confirming no init is running, remove .env.init and retry if .env is absent";
const VERSION: &str = "Pass --version to the release's FUKULOW_VERSION (TAG@sha256: followed by 64 lowercase hex digits)";
const DOMAIN: &str =
    "Pass --domain to your deployment hostname, or use --proxy trial for localhost";
const LOCALHOST: &str = "Use --proxy trial for localhost or its subdomains";

struct WorkDir(PathBuf);

impl WorkDir {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("fukulow-init-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn command(&self) -> Command {
        let mut command = Command::new(BINARY);
        command
            .env_clear()
            .env("RUST_LOG", "trace")
            .current_dir(&self.0)
            .arg("init");
        command
    }

    fn shell(&self, script: &str) -> Command {
        let mut command = Command::new("/bin/sh");
        command
            .env_clear()
            .env("RUST_LOG", "trace")
            .current_dir(&self.0)
            .args(["-c", script, "init-test"]);
        command
    }

    fn env_path(&self) -> PathBuf {
        self.0.join(".env")
    }

    fn assert_settings(&self, proxy: &str, domain: &str, output: &Output) {
        let path = self.env_path();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let contents = fs::read_to_string(path).unwrap();
        let mut lines = contents.lines();
        for (key, value) in [
            ("FUKULOW_VERSION", PIN),
            ("COMPOSE_PROFILES", proxy),
            ("FUKULOW_DOMAIN", domain),
        ] {
            assert!(
                lines
                    .next()
                    .is_some_and(|line| line == format!("{key}={value}"))
            );
        }
        let [setup, owner, app] = [
            "FUKULOW_SETUP_TOKEN=",
            "POSTGRES_PASSWORD=",
            "POSTGRES_APP_PASSWORD=",
        ]
        .map(|key| {
            let value = lines
                .next()
                .unwrap()
                .strip_prefix(key)
                .expect("credential key missing");
            assert!(
                value.len() == 64
                    && value
                        .bytes()
                        .all(|byte| b"0123456789abcdef".contains(&byte))
            );
            value
        });
        assert!(setup != owner && setup != app && owner != app);
        for secret in [setup, owner, app] {
            assert_no_secret(output, secret);
        }
        assert!(lines.next().is_none() && contents.ends_with('\n'));
        assert_eq!(fs::read_dir(&self.0).unwrap().count(), 1);
    }
}

impl Drop for WorkDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn assert_no_secret(output: &Output, secret: &str) {
    // The production tracing subscriber writes to stderr. Keep assertions from
    // printing captured output if a regression exposes credentials there.
    for stream in [&output.stdout, &output.stderr] {
        assert!(
            !stream
                .windows(secret.len())
                .any(|bytes| bytes == secret.as_bytes())
        );
    }
}

fn assert_refused(output: Output, diagnostics: &[&str]) {
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert!(
        diagnostics
            .iter()
            .any(|diagnostic| output.stderr == format!("Error: {diagnostic:?}\n").as_bytes())
    );
}

#[test]
fn init_writes_private_distinct_secrets() {
    for (umask, options, proxy, domain) in [
        (
            "000",
            vec!["--domain", "chat.example.com"],
            "caddy",
            "chat.example.com",
        ),
        (
            "777",
            vec!["--proxy", "nginx", "--domain", "chat.example.com"],
            "nginx",
            "chat.example.com",
        ),
        (
            "022",
            vec!["--proxy", "none", "--domain", "chat.example.com"],
            "none",
            "chat.example.com",
        ),
        ("022", vec!["--proxy", "trial"], "trial", "localhost"),
        (
            "022",
            vec!["--proxy", "trial", "--domain", "localhost"],
            "trial",
            "localhost",
        ),
    ] {
        let dir = WorkDir::new();
        let output = dir
            .shell("umask \"$1\"; shift; exec \"$@\"")
            .args([umask, BINARY, "init", "--version", PIN])
            .args(options)
            .output()
            .unwrap();
        assert!(output.status.success());
        dir.assert_settings(proxy, domain, &output);
        assert!(output.stdout.is_empty() && output.stderr.is_empty());
    }
}

#[test]
fn init_preserves_existing_paths_and_serializes_publication() {
    let dir = WorkDir::new();
    let path = dir.env_path();
    let mut command = dir.command();
    command.args(["--version", PIN, "--proxy", "trial"]);
    fs::write(&path, b"existing-test-only-content").unwrap();
    assert_refused(command.output().unwrap(), &[EXISTS]);
    assert!(fs::read(&path).unwrap() == b"existing-test-only-content");
    fs::remove_file(&path).unwrap();

    let absent = dir.0.join("absent-target");
    symlink(&absent, &path).unwrap();
    assert_refused(command.output().unwrap(), &[EXISTS]);
    assert_eq!(fs::read_link(&path).unwrap(), absent);
    assert!(!absent.exists());
    fs::write(&absent, b"symlink-target-test-only-content").unwrap();
    assert_refused(command.output().unwrap(), &[EXISTS]);
    assert_eq!(fs::read_link(&path).unwrap(), absent);
    assert!(fs::read(&absent).unwrap() == b"symlink-target-test-only-content");
    fs::remove_file(&path).unwrap();
    fs::remove_file(absent).unwrap();

    fs::create_dir(&path).unwrap();
    assert_refused(command.output().unwrap(), &[EXISTS]);
    fs::remove_dir(&path).unwrap();

    assert!(dir.shell("mkfifo .env").status().unwrap().success());
    assert_refused(command.output().unwrap(), &[EXISTS]);
    fs::remove_file(&path).unwrap();

    let children: Vec<_> = (0..8)
        .map(|_| {
            command
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap()
        })
        .collect();
    let mut winner = None;
    for child in children {
        let output = child.wait_with_output().unwrap();
        if output.status.success() {
            assert!(winner.is_none());
            assert!(output.stdout.is_empty() && output.stderr.is_empty());
            winner = Some(output);
        } else {
            assert_refused(output, &[EXISTS, STAGED]);
        }
    }
    dir.assert_settings("trial", "localhost", &winner.unwrap());
}

#[test]
fn init_rejects_invalid_arguments_without_echoing_values() {
    let dir = WorkDir::new();
    for (args, diagnostic) in [
        (vec![], VERSION),
        (
            vec![
                "--version",
                PIN,
                "--domain",
                "test-only\nPOSTGRES_PASSWORD=injected",
            ],
            "Pass --domain to a DNS hostname such as chat.example.com",
        ),
        (
            vec!["--version", PIN, "--proxy", "invalid-profile-test-only"],
            "Pass --proxy to caddy, nginx, none or trial",
        ),
    ] {
        assert_refused(dir.command().args(args).output().unwrap(), &[diagnostic]);
    }
    let digest = "a".repeat(64);
    for version in [
        format!("tag@sha256:{}", digest.to_uppercase()),
        format!("tag@sha256:{}", &digest[..63]),
        format!("tag@sha256:{digest}\n"),
        format!("tag=bad@sha256:{digest}"),
        format!("@sha256:{digest}"),
        format!("tag{digest}"),
    ] {
        assert_refused(
            dir.command()
                .args(["--version", &version])
                .output()
                .unwrap(),
            &[VERSION],
        );
    }
    for proxy in ["caddy", "nginx", "none"] {
        assert_refused(
            dir.command()
                .args(["--version", PIN, "--proxy", proxy])
                .output()
                .unwrap(),
            &[DOMAIN],
        );
    }
    assert_refused(
        dir.command().args(["--version", PIN]).output().unwrap(),
        &[DOMAIN],
    );
    assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 0);
}

#[test]
fn init_cleans_up_after_failed_write() {
    let dir = WorkDir::new();
    // Ignore SIGXFSZ so the actual file write returns EFBIG.
    let output = dir
        .shell("trap '' XFSZ; ulimit -f 0 || exit 90; exec \"$@\"")
        .args([BINARY, "init", "--version", PIN, "--proxy", "trial"])
        .output()
        .unwrap();
    assert_refused(
        output,
        &["Cannot write .env; check file permissions and disk space"],
    );
    assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 0);
}

#[test]
fn init_refuses_localhost_for_production_profiles() {
    let dir = WorkDir::new();
    for proxy in ["caddy", "nginx", "none"] {
        for domain in ["localhost", "LOCALHOST", "app.localhost", "app.LOCALHOST"] {
            assert_refused(
                dir.command()
                    .args(["--version", PIN, "--proxy", proxy, "--domain", domain])
                    .output()
                    .unwrap(),
                &[LOCALHOST],
            );
        }
    }
    assert_refused(
        dir.command()
            .args(["--version", PIN, "--domain", "localhost"])
            .output()
            .unwrap(),
        &[LOCALHOST],
    );
    assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 0);
}

#[test]
fn init_refuses_lone_staging_file() {
    let dir = WorkDir::new();
    let stage = dir.0.join(".env.init");
    let staged = b"interrupted-test-only-content";
    fs::write(&stage, staged).unwrap();
    assert_refused(
        dir.command()
            .args(["--version", PIN, "--proxy", "trial"])
            .output()
            .unwrap(),
        &[STAGED],
    );
    assert_eq!(fs::read(&stage).unwrap(), staged);
    assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 1);
}

#[test]
fn init_refuses_interrupted_staging() {
    let dir = WorkDir::new();
    #[cfg(target_os = "linux")]
    let unnamed = rustix::fs::openat(
        rustix::fs::CWD,
        &dir.0,
        rustix::fs::OFlags::TMPFILE | rustix::fs::OFlags::WRONLY,
        rustix::fs::Mode::RUSR | rustix::fs::Mode::WUSR,
    )
    .is_ok();
    #[cfg(not(target_os = "linux"))]
    let unnamed = false;
    // With its default disposition, SIGXFSZ terminates init at the first write.
    let output = dir
        .shell("ulimit -c 0; ulimit -f 0 || exit 90; exec \"$@\"")
        .args([BINARY, "init", "--version", PIN, "--proxy", "trial"])
        .output()
        .unwrap();
    assert!(output.status.signal().is_some());
    assert!(output.stdout.is_empty() && output.stderr.is_empty());
    let stage = dir.0.join(".env.init");
    let mut command = dir.command();
    command.args(["--version", PIN, "--proxy", "trial"]);
    if unnamed {
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 0);
    } else {
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 1);
        assert_eq!(
            fs::metadata(&stage).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_refused(command.output().unwrap(), &[STAGED]);
        fs::remove_file(&stage).unwrap();
    }

    let output = command.output().unwrap();
    assert!(output.status.success());
    dir.assert_settings("trial", "localhost", &output);
    // A kill after publication can leave both names for the same inode.
    let path = dir.env_path();
    fs::hard_link(&path, &stage).unwrap();
    let published = fs::read(&path).unwrap();
    assert_refused(command.output().unwrap(), &[STAGED]);
    assert!(fs::read(&path).unwrap() == published);
    assert!(fs::read(&stage).unwrap() == published);
}
