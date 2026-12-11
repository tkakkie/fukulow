use std::{convert::Infallible, fmt::Write};

use axum::{
    body::{Body, Bytes},
    extract::{Path, State, rejection::PathRejection},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use uuid::Uuid;

use super::{
    download::{self, Metadata},
    download_range::{self, Selection},
    handler::FileBytes,
    unavailable,
};
use crate::{
    AppState,
    auth::{ApiError, ErrorBody, RetryAfterSeconds, scoped_session::ScopedSession},
    blobs::BlobKey,
};

pub(crate) const PATH: &str = "/api/v1/orgs/{org}/attachments/{id}";

#[derive(Deserialize)]
pub(crate) struct DownloadPath {
    org: Uuid,
    id: Uuid,
}

#[utoipa::path(
    get, path = PATH, tag = "attachments",
    security(("cookie" = []), ("bearer" = [])),
    params(
        ("org" = Uuid, Path, description = "Organization UUID"),
        ("id" = Uuid, Path, description = "Attachment UUID"),
        ("Range" = Option<String>, Header, description = "One byte range. Multiple ranges get the full representation."),
        ("If-Range" = Option<String>, Header, description = "The strong ETag required to honor Range."),
        ("If-None-Match" = Option<String>, Header, description = "Return 304 when a validator matches after authorization."),
    ),
    responses(
        (status = 200, description = "Full Attachment bytes",
            content((inline(FileBytes) = "application/octet-stream"), (inline(FileBytes) = "image/png"), (inline(FileBytes) = "image/jpeg"), (inline(FileBytes) = "image/gif"), (inline(FileBytes) = "image/webp")),
            headers(("ETag" = String), ("Content-Disposition" = String), ("Content-Length" = u64), ("Accept-Ranges" = String),
                ("Cache-Control" = String), ("Content-Security-Policy" = String), ("X-Content-Type-Options" = String), ("Cross-Origin-Resource-Policy" = String))),
        (status = 206, description = "One satisfiable byte range",
            content((inline(FileBytes) = "application/octet-stream"), (inline(FileBytes) = "image/png"), (inline(FileBytes) = "image/jpeg"), (inline(FileBytes) = "image/gif"), (inline(FileBytes) = "image/webp")),
            headers(("Content-Range" = String), ("ETag" = String), ("Content-Disposition" = String), ("Content-Length" = u64), ("Accept-Ranges" = String),
                ("Cache-Control" = String), ("Content-Security-Policy" = String), ("X-Content-Type-Options" = String), ("Cross-Origin-Resource-Policy" = String))),
        (status = 304, description = "Authorized Attachment matches If-None-Match. No blob access.", headers(("ETag" = String), ("Cache-Control" = String))),
        (status = 400, description = "Invalid Organization or Attachment UUID", body = ErrorBody),
        (status = 401, description = "Missing or invalid Account Session", body = ErrorBody),
        (status = 404, description = "Attachment unavailable. When disabled the absent route gives an empty 404.", body = ErrorBody),
        (status = 416, description = "Authorized Attachment has no bytes in the requested range", body = ErrorBody,
            headers(("Content-Range" = String, description = "Unsatisfied byte range with representation length"))),
        (status = 429, description = "Download capacity exceeded", body = ErrorBody, headers(("Retry-After" = inline(RetryAfterSeconds)))),
        (status = 500, description = "Database failure or invalid stored metadata", body = ErrorBody),
        (status = 503, description = "Class B refusal or Attachment storage unavailable", body = ErrorBody, headers(("Retry-After" = inline(RetryAfterSeconds)))),
    ),
)]
pub(crate) async fn get_attachment(
    State(state): State<AppState>,
    session: ScopedSession,
    path: Result<Path<DownloadPath>, PathRejection>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    serve(state, session, path, headers, false).await
}

#[utoipa::path(
    head, path = PATH, tag = "attachments",
    security(("cookie" = []), ("bearer" = [])),
    params(
        ("org" = Uuid, Path, description = "Organization UUID"),
        ("id" = Uuid, Path, description = "Attachment UUID"),
        ("If-None-Match" = Option<String>, Header, description = "Return 304 when a validator matches after authorization."),
    ),
    responses(
        (status = 200, description = "Attachment headers without a body. Range is ignored.",
            headers(("Content-Type" = String), ("ETag" = String), ("Content-Disposition" = String), ("Content-Length" = u64), ("Accept-Ranges" = String),
                ("Cache-Control" = String), ("Content-Security-Policy" = String), ("X-Content-Type-Options" = String), ("Cross-Origin-Resource-Policy" = String))),
        (status = 304, description = "Authorized Attachment matches If-None-Match. No blob access.", headers(("ETag" = String), ("Cache-Control" = String))),
        (status = 400, description = "Invalid Organization or Attachment UUID"),
        (status = 401, description = "Missing or invalid Account Session"),
        (status = 404, description = "Attachment unavailable or feature disabled"),
        (status = 429, description = "Download capacity exceeded", headers(("Retry-After" = inline(RetryAfterSeconds)))),
        (status = 500, description = "Database failure or invalid stored metadata"),
        (status = 503, description = "Class B refusal or Attachment storage unavailable", headers(("Retry-After" = inline(RetryAfterSeconds)))),
    ),
)]
pub(crate) async fn head_attachment(
    State(state): State<AppState>,
    session: ScopedSession,
    path: Result<Path<DownloadPath>, PathRejection>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    serve(state, session, path, headers, true).await
}

async fn serve(
    state: AppState,
    session: ScopedSession,
    path: Result<Path<DownloadPath>, PathRejection>,
    request_headers: HeaderMap,
    head: bool,
) -> Result<Response, ApiError> {
    let Path(path) = path.map_err(|_| ApiError::bad_request())?;
    let key = BlobKey {
        organization_id: path.org,
        attachment_id: path.id,
    };
    let authorized = download::authorize(&state.pool, &session, key).await?;
    let (member, metadata) = &authorized;
    let etag = content_etag(&metadata.sha256)?;
    let length = u64::try_from(metadata.content_length).map_err(|_| ApiError::internal())?;

    if download_range::not_modified(&request_headers, &etag) {
        return download::handoff(state.pool, session, key, authorized, None, move |_| {
            // An exact zero-size hint makes Axum add Content-Length to HEAD.
            let body =
                Body::from_stream(futures_util::stream::empty::<Result<Bytes, Infallible>>());
            let mut response = (StatusCode::NOT_MODIFIED, body).into_response();
            validator_headers(response.headers_mut(), etag);
            Ok(response)
        })
        .await;
    }

    let selection = if head {
        Selection::Full
    } else {
        download_range::select(&request_headers, &etag, length)
    };
    let (status, start, bytes, content_range) = match selection {
        Selection::Full => (StatusCode::OK, 0, length, None),
        Selection::Partial { start, end } => (
            StatusCode::PARTIAL_CONTENT,
            start,
            end - start + 1,
            Some(header_value(&format!("bytes {start}-{end}/{length}"))?),
        ),
        Selection::Unsatisfiable => {
            let mut response = ApiError(
                StatusCode::RANGE_NOT_SATISFIABLE,
                "attachment_range_unsatisfiable",
                None,
            )
            .into_response();
            response.headers_mut().insert(
                header::CONTENT_RANGE,
                header_value(&format!("bytes */{length}"))?,
            );
            return download::handoff(state.pool, session, key, authorized, None, |_| Ok(response))
                .await;
        }
    };
    let uploads = state.attachment_uploads.ok_or_else(unavailable)?;
    let deadline = uploads.download_deadline();
    let download = uploads
        .prepare_download(&state.pool, key, *member, length, start, deadline)
        .await;
    download::handoff(
        state.pool,
        session,
        key,
        authorized,
        Some(deadline),
        move |metadata| {
            let mut response = (status, download?.into_body(bytes, head)?).into_response();
            let headers = response.headers_mut();
            validator_headers(headers, etag);
            representation_headers(headers, metadata)?;
            headers.insert(header::CONTENT_LENGTH, bytes.into());
            if let Some(range) = content_range {
                headers.insert(header::CONTENT_RANGE, range);
            }
            Ok(response)
        },
    )
    .await
}

fn validator_headers(headers: &mut HeaderMap, etag: HeaderValue) {
    headers.insert(header::ETAG, etag);
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("sandbox; default-src 'none'; frame-ancestors 'none'"),
    );
    headers.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
}

fn representation_headers(headers: &mut HeaderMap, metadata: Metadata) -> Result<(), ApiError> {
    let (disposition, media_type) = match metadata.inline_type.as_deref() {
        Some("image/png") => ("inline", "image/png"),
        Some("image/jpeg") => ("inline", "image/jpeg"),
        Some("image/gif") => ("inline", "image/gif"),
        Some("image/webp") => ("inline", "image/webp"),
        _ => ("attachment", "application/octet-stream"),
    };
    let name = metadata.file_name.as_deref().unwrap_or("attachment");
    let mut value = format!("{disposition}; filename=\"attachment\"; filename*=UTF-8''");
    for byte in name.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            value.push(char::from(byte));
        } else {
            write!(value, "%{byte:02X}").map_err(|_| ApiError::internal())?;
        }
    }
    headers.insert(header::CONTENT_DISPOSITION, header_value(&value)?);
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(media_type));
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    Ok(())
}

fn content_etag(sha256: &[u8]) -> Result<HeaderValue, ApiError> {
    if sha256.len() != 32 {
        return Err(ApiError::internal());
    }
    let mut value = String::with_capacity(66);
    value.push('"');
    for byte in sha256 {
        write!(value, "{byte:02x}").map_err(|_| ApiError::internal())?;
    }
    value.push('"');
    header_value(&value)
}

fn header_value(value: &str) -> Result<HeaderValue, ApiError> {
    HeaderValue::from_str(value).map_err(|_| ApiError::internal())
}
