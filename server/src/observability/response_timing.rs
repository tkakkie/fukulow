use axum::{http::HeaderValue, response::Response};
use std::time::Duration;
use uuid::Uuid;

pub(crate) fn add_timing_headers(
    response: &mut Response,
    request_id: Uuid,
    app: Duration,
    wait: Duration,
    count: u64,
    hold: Duration,
) {
    let headers = response.headers_mut();
    let mut id = Uuid::encode_buffer();
    if let Ok(value) = HeaderValue::from_str(request_id.hyphenated().encode_lower(&mut id)) {
        headers.insert("x-fukulow-request-id", value);
    }
    let ms = |duration: Duration| duration.as_secs_f64() * 1000.0;
    let timing = format!(
        "app;dur={:.3}, pool;dur={:.3};desc=\"{count}\", hold;dur={:.3}",
        ms(app),
        ms(wait),
        ms(hold),
    );
    if let Ok(value) = HeaderValue::try_from(timing) {
        headers.insert("server-timing", value);
    }
}
