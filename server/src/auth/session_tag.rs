use std::sync::{Arc, OnceLock};

use axum::{
    extract::Request,
    http::{HeaderValue, StatusCode, request::Parts},
    middleware::Next,
    response::Response,
};
use sha2::{Digest, Sha256};

const HEADER: &str = "x-fukulow-session-tag";

#[derive(Clone, Default)]
struct AuthenticatedSession(Arc<OnceLock<String>>);

pub(super) fn derive(token_hash: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut hash = Sha256::new();
    hash.update(b"fukulow:session-tag:v1\0");
    hash.update(token_hash);
    let mut tag = String::with_capacity(64);
    for byte in hash.finalize() {
        tag.push(char::from(HEX[usize::from(byte >> 4)]));
        tag.push(char::from(HEX[usize::from(byte & 15)]));
    }
    tag
}

pub(super) fn record(parts: &Parts, token_hash: &[u8]) {
    if let Some(session) = parts.extensions.get::<AuthenticatedSession>() {
        session.0.get_or_init(|| derive(token_hash));
    }
}

pub(super) fn insert(response: &mut Response, tag: &str) {
    // The tag is a hex digest and always representable as a header value.
    if let Ok(value) = HeaderValue::from_str(tag) {
        response.headers_mut().insert(HEADER, value);
    }
}

pub(crate) async fn header(mut request: Request, next: Next) -> Response {
    let session = AuthenticatedSession::default();
    request.extensions_mut().insert(session.clone());
    let mut response = next.run(request).await;
    if response.status() == StatusCode::UNAUTHORIZED {
        response.headers_mut().remove(HEADER);
    } else if let Some(tag) = session.0.get() {
        insert(&mut response, tag);
    }
    response
}
