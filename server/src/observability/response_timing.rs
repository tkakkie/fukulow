use super::{TARGET, method};
use axum::{
    extract::{MatchedPath, Request},
    http::HeaderValue,
    response::Response,
};
use std::time::{Duration, Instant};
use tracing::Instrument;
use uuid::Uuid;

pub(crate) async fn observe_request(
    request: Request,
    respond: impl AsyncFnOnce(Request, Uuid) -> Response,
) -> Response {
    let request_id = Uuid::new_v4();
    let span = tracing::info_span!(target: TARGET, "http_request", request_id = %request_id,
        method = method(request.method()),
        route = request.extensions().get::<MatchedPath>().map_or("<unmatched>", MatchedPath::as_str),
        status = tracing::field::Empty, duration_ms = tracing::field::Empty);
    async move {
        let started = Instant::now();
        let response = respond(request, request_id).await;
        let span = tracing::Span::current();
        span.record("status", response.status().as_u16());
        span.record("duration_ms", started.elapsed().as_secs_f64() * 1000.0);
        tracing::info!(target: TARGET, event = "http_completed");
        response
    }
    .instrument(span)
    .await
}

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
