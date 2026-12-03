use serde_json::{Value, json};
use std::process::Command;

fn command_output(program: &str, args: &[&str]) -> Option<String> {
    let output = Command::new(program).args(args).output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

pub(super) fn host_facts() -> Value {
    let sysctl = |key| command_output("sysctl", &["-n", key]);
    let (backlog_key, ports) = match std::env::consts::OS {
        "macos" => (
            "kern.ipc.somaxconn",
            sysctl("net.inet.ip.portrange.first")
                .zip(sysctl("net.inet.ip.portrange.last"))
                .map(|(first, last)| format!("{first} {last}")),
        ),
        _ => (
            "net.core.somaxconn",
            std::fs::read_to_string("/proc/sys/net/ipv4/ip_local_port_range").ok(),
        ),
    };
    let somaxconn = sysctl(backlog_key).and_then(|value| value.parse::<u32>().ok());
    let ports = ports
        .map(|value| {
            value
                .split_whitespace()
                .map(str::parse::<u16>)
                .collect::<Result<Vec<_>, _>>()
        })
        .and_then(Result::ok);
    // Both probes use TcpListener::bind. Cargo.lock's Mio uses listen(128)
    // on macOS/Linux, and the kernel caps the backlog at somaxconn.
    let listener_backlog = 128;
    json!({
        "os": command_output("uname", &["-smr"]),
        "somaxconn_key": backlog_key,
        "somaxconn": somaxconn,
        "ulimit_n": command_output("sh", &["-c", "ulimit -n"]),
        "ephemeral_port_range": ports,
        "listener_backlog_requested": listener_backlog,
        "listener_backlog_effective": somaxconn.map(|max| max.min(listener_backlog)),
    })
}
