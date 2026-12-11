use std::env::{VarError, var};
use std::net::{Ipv4Addr, SocketAddr};

pub(super) fn cookie_secure(
    proxy_peers: Option<&str>,
    proxy_header: Option<&str>,
) -> Result<bool, String> {
    let secure = boolean_env("FUKULOW_COOKIE_SECURE", true)?;
    let trial = boolean_env("FUKULOW_HTTP_TRIAL", false)?;
    match (secure, trial) {
        (true, false) => Ok(true),
        (false, true) if proxy_peers.is_none() && proxy_header.is_none() => Ok(false),
        (false, true) => Err(
            "FUKULOW_HTTP_TRIAL requires no proxy trust; unset FUKULOW_TRUSTED_PROXIES and FUKULOW_CLIENT_IP_HEADER for local HTTP".into(),
        ),
        (false, false) => Err(
            "FUKULOW_COOKIE_SECURE=false requires FUKULOW_HTTP_TRIAL=true for local HTTP; set FUKULOW_COOKIE_SECURE=true for HTTPS".into(),
        ),
        (true, true) => Err(
            "FUKULOW_HTTP_TRIAL conflicts with Secure cookies; unset FUKULOW_HTTP_TRIAL for HTTPS or select only the local trial overlay".into(),
        ),
    }
}

fn boolean_env(name: &str, default: bool) -> Result<bool, String> {
    match var(name).as_deref() {
        Ok("true") => Ok(true),
        Ok("false") => Ok(false),
        Err(VarError::NotPresent) => Ok(default),
        _ => Err(format!("{name} must be true or false")),
    }
}

pub(super) fn validate_bind(addr: &str) -> Result<(), String> {
    let loopback_publish = boolean_env("FUKULOW_HTTP_TRIAL_LOOPBACK_PUBLISH", false)?;
    // The app cannot inspect the host's Docker port mapping. The trial overlay pins it.
    if addr.parse::<SocketAddr>().is_ok_and(|addr| {
        addr.ip().is_loopback() || (loopback_publish && addr.ip() == Ipv4Addr::UNSPECIFIED)
    }) {
        Ok(())
    } else {
        Err(
            "FUKULOW_ADDR must be a loopback IP and port for FUKULOW_HTTP_TRIAL; use 127.0.0.1:8080 or the loopback-published trial overlay".into(),
        )
    }
}
