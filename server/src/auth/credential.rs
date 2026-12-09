use axum::{
    http::{HeaderMap, HeaderValue, header},
    response::Response,
};
use sha2::{Digest, Sha256};

use super::ApiError;
use crate::AppState;

pub(super) const COOKIE: &str = "fukulow_session";
pub(super) const SECURE_COOKIE: &str = "__Host-fukulow_session";

pub(super) fn cookie(state: &AppState, token: &str, seconds: u32) -> String {
    format!(
        "{}={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={seconds}{}",
        cookie_name(state.cookie_secure),
        if state.cookie_secure { "; Secure" } else { "" }
    )
}

pub(super) fn cookie_name(secure: bool) -> &'static str {
    if secure { SECURE_COOKIE } else { COOKIE }
}

pub(super) fn clear_legacy_cookie(state: &AppState, response: &mut Response) {
    if state.cookie_secure {
        response.headers_mut().append(
            header::SET_COOKIE,
            HeaderValue::from_static(
                "fukulow_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0; Secure",
            ),
        );
    }
}

pub(super) fn credential_hash(headers: &HeaderMap, secure: bool) -> Result<Vec<u8>, ApiError> {
    let token = credential(headers, secure)?;
    if !(64..=128).contains(&token.len()) || !token.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err(ApiError::unauthorized());
    }
    Ok(Sha256::digest(token.as_bytes()).to_vec())
}

fn credential(headers: &HeaderMap, secure: bool) -> Result<&str, ApiError> {
    // An explicit Authorization header always wins; never silently fall back to a cookie.
    if headers.contains_key(header::AUTHORIZATION) {
        let mut values = headers.get_all(header::AUTHORIZATION).iter();
        let value = values
            .next()
            .ok_or_else(ApiError::unauthorized)?
            .to_str()
            .map_err(|_| ApiError::unauthorized())?;
        if values.next().is_some() {
            return Err(ApiError::unauthorized());
        }
        let (scheme, token) = value.split_once(' ').ok_or_else(ApiError::unauthorized)?;
        if !scheme.eq_ignore_ascii_case("bearer") {
            return Err(ApiError::unauthorized());
        }
        return Ok(token);
    }
    let mut token = None;
    for value in headers.get_all(header::COOKIE) {
        for cookie in value
            .to_str()
            .map_err(|_| ApiError::unauthorized())?
            .split(';')
        {
            if let Some((name, value)) = cookie.trim().split_once('=')
                && name == cookie_name(secure)
            {
                if token.is_some() {
                    return Err(ApiError::unauthorized());
                }
                token = Some(value);
            }
        }
    }
    token.ok_or_else(ApiError::unauthorized)
}
