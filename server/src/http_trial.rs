use std::env::{VarError, var};
use std::net::{Ipv4Addr, SocketAddr};

pub(super) fn cookie_secure(
    proxy_peers: Option<&str>,
    proxy_header: Option<&str>,
) -> Result<bool, &'static str> {
    let secure = match var("FUKULOW_COOKIE_SECURE").as_deref() {
        Ok("false") => false,
        Ok("true") | Err(VarError::NotPresent) => true,
        _ => return Err("FUKULOW_COOKIE_SECURE must be true or false"),
    };
    let trial = match var("FUKULOW_HTTP_TRIAL").as_deref() {
        Ok("true") => true,
        Ok("false") | Err(VarError::NotPresent) => false,
        _ => return Err("FUKULOW_HTTP_TRIAL must be true or false"),
    };
    match (secure, trial) {
        (true, false) => Ok(true),
        (false, true) if proxy_peers.is_none() && proxy_header.is_none() => Ok(false),
        (false, true) => Err(
            "FUKULOW_HTTP_TRIAL requires no proxy trust; unset FUKULOW_TRUSTED_PROXIES and FUKULOW_CLIENT_IP_HEADER for local HTTP",
        ),
        (false, false) => Err(
            "FUKULOW_COOKIE_SECURE=false requires FUKULOW_HTTP_TRIAL=true for local HTTP; set FUKULOW_COOKIE_SECURE=true for HTTPS",
        ),
        (true, true) => Err(
            "FUKULOW_HTTP_TRIAL conflicts with Secure cookies; unset FUKULOW_HTTP_TRIAL for HTTPS or select only the local trial overlay",
        ),
    }
}

pub(super) fn validate_bind(addr: &str) -> Result<(), &'static str> {
    let loopback_publish = match var("FUKULOW_HTTP_TRIAL_LOOPBACK_PUBLISH").as_deref() {
        Ok("true") => true,
        Ok("false") | Err(VarError::NotPresent) => false,
        _ => return Err("FUKULOW_HTTP_TRIAL_LOOPBACK_PUBLISH must be true or false"),
    };
    // The app cannot inspect the host's Docker port mapping. The trial overlay pins it.
    if addr.parse::<SocketAddr>().is_ok_and(|addr| {
        addr.ip().is_loopback() || (loopback_publish && addr.ip() == Ipv4Addr::UNSPECIFIED)
    }) {
        Ok(())
    } else {
        Err(
            "FUKULOW_ADDR must be a loopback IP and port for FUKULOW_HTTP_TRIAL; use 127.0.0.1:8080 or the loopback-published trial overlay",
        )
    }
}
