use super::support::request;
use axum::{
    Router,
    http::{StatusCode, header},
    response::Response,
};
use serde_json::Value;

pub(super) fn set_cookie(response: &Response) -> &str {
    response.headers()[header::SET_COOKIE].to_str().unwrap()
}

pub(super) fn cookie_pair(set_cookie: &str) -> &str {
    set_cookie.split(';').next().unwrap()
}

pub(super) fn cookie_token(cookie_pair: &str) -> &str {
    cookie_pair.split_once('=').unwrap().1
}

pub(super) fn bearer_value(token: &str) -> String {
    format!("Bearer {token}")
}

pub(super) fn session_token(session: &Value) -> &str {
    session["token"].as_str().unwrap()
}

pub(super) async fn assert_session_ended(app: &Router, credential: (&str, &str)) {
    assert_eq!(
        request(app, "GET", "/api/v1/me", Value::Null, &[credential])
            .await
            .status(),
        StatusCode::UNAUTHORIZED,
        "ended Session still accepted via {}",
        credential.0
    );
}
