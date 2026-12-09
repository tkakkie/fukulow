use std::env::{VarError, var};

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
