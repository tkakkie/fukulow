use super::{Intent, too_large, unavailable, uploads::UploadedAttachment};
use crate::{
    AppState,
    auth::{ApiError, Auth, ErrorBody, RetryAfterSeconds},
};
use axum::{
    Json, Router,
    body::Body,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    routing::put,
};
use serde::Deserialize;
use utoipa::{
    PartialSchema, ToSchema,
    openapi::{
        RefOr,
        schema::{KnownFormat, Object, Schema, SchemaFormat, Type},
    },
};
use uuid::Uuid;

const PATH: &str = "/api/v1/orgs/{org}/channels/{channel_id}/attachments/{client_upload_id}";
const FILE_NAME: &str = "x-attachment-filename";
const MAX_NAME_BYTES: usize = 255;

pub(crate) fn mount(router: Router<AppState>, enabled: bool) -> Router<AppState> {
    if enabled {
        use super::download_handler::{self, get_attachment, head_attachment};
        router.route(PATH, put(upload)).route(
            download_handler::PATH,
            axum::routing::get(get_attachment).head(head_attachment),
        )
    } else {
        router
    }
}

#[derive(Deserialize)]
pub(crate) struct UploadPath {
    channel_id: Uuid,
    client_upload_id: Uuid,
}

pub(super) struct FileBytes;

impl PartialSchema for FileBytes {
    fn schema() -> RefOr<Schema> {
        Object::builder()
            .schema_type(Type::String)
            .format(Some(SchemaFormat::KnownFormat(KnownFormat::Binary)))
            .into()
    }
}

impl ToSchema for FileBytes {}

#[utoipa::path(
    put, path = "/api/v1/orgs/{org}/channels/{channel_id}/attachments/{client_upload_id}", tag = "attachments",
    security(("cookie" = []), ("bearer" = [])),
    params(
        ("org" = Uuid, Path, description = "Organization UUID"),
        ("channel_id" = Uuid, Path, description = "Target Channel UUID"),
        ("client_upload_id" = Uuid, Path, description = "Stable client upload UUID"),
        ("Content-Length" = i64, Header, description = "Exact byte length of the file"),
        ("X-Attachment-Filename" = String, Header, description = "File name as percent-encoded UTF-8, at most 255 decoded bytes. Path separators and bidirectional controls are replaced with underscores."),
    ),
    request_body(content = inline(FileBytes), content_type = "application/octet-stream", description = "Raw file bytes. Declared MIME is ignored."),
    responses(
        (status = 201, description = "Stored Attachment or its canonical retry result", body = UploadedAttachment),
        (status = 400, description = "Invalid upload intent or body", body = ErrorBody),
        (status = 401, description = "Missing or invalid Account Session", body = ErrorBody),
        (status = 404, description = "Channel unavailable or upload key expired. When disabled the absent route gives an empty 404", body = ErrorBody),
        (status = 408, description = "Upload body deadline elapsed", body = ErrorBody),
        (status = 409, description = "Channel cannot be posted to, quota exhausted, conflicting intent or upload in progress", body = ErrorBody,
            headers(("Retry-After" = inline(RetryAfterSeconds), description = "Present if an upload is in progress"))),
        (status = 411, description = "Content-Length required", body = ErrorBody),
        (status = 413, description = "File exceeds upload limit", body = ErrorBody),
        (status = 429, description = "Upload capacity or rate exceeded", body = ErrorBody,
            headers(("Retry-After" = inline(RetryAfterSeconds), description = "Seconds before retrying"))),
        (status = 500, description = "Internal upload error", body = ErrorBody),
        (status = 503, description = "Attachment storage is temporarily unavailable", body = ErrorBody,
            headers(("Retry-After" = inline(RetryAfterSeconds), description = "Seconds before retrying"))),
    )
)]
pub(crate) async fn upload(
    State(state): State<AppState>,
    auth: Auth,
    path: Result<Path<UploadPath>, axum::extract::rejection::PathRejection>,
    headers: HeaderMap,
    body: Body,
) -> Result<(StatusCode, Json<UploadedAttachment>), ApiError> {
    let Path(path) = path.map_err(|_| ApiError::bad_request())?;
    // The raw Body bypasses buffered extractors. Upload admission checks this
    // length against the route cap and the streaming reader enforces it.
    let length = content_length(&headers)?;
    let name = file_name(&headers)?;
    let intent = Intent {
        org: auth.identity.organization.organization_id,
        uploader: auth.identity.member.id,
        channel: path.channel_id,
        client_id: path.client_upload_id,
        length,
        name,
    };
    let uploads = state.attachment_uploads.ok_or_else(unavailable)?;
    let stored = uploads.upload(state.pool, auth, intent, body).await?;
    Ok((StatusCode::CREATED, Json(stored)))
}

fn content_length(headers: &HeaderMap) -> Result<i64, ApiError> {
    let mut values = headers.get_all(header::CONTENT_LENGTH).iter();
    let value = values.next().ok_or(ApiError(
        StatusCode::LENGTH_REQUIRED,
        "content_length_required",
        None,
    ))?;
    let bytes = value.as_bytes();
    if values.next().is_some() || bytes.is_empty() || !bytes.iter().all(u8::is_ascii_digit) {
        return Err(ApiError::bad_request());
    }
    value
        .to_str()
        .map_err(|_| ApiError::bad_request())?
        .parse()
        .map_err(|_| too_large())
}

fn file_name(headers: &HeaderMap) -> Result<String, ApiError> {
    let mut values = headers.get_all(FILE_NAME).iter();
    let bytes = values.next().ok_or_else(ApiError::bad_request)?.as_bytes();
    if values.next().is_some() || bytes.is_empty() || bytes.len() > MAX_NAME_BYTES * 3 {
        return Err(ApiError::bad_request());
    }
    let mut decoded = Vec::with_capacity(bytes.len().min(MAX_NAME_BYTES));
    let mut bytes = bytes.iter().copied();
    while let Some(byte) = bytes.next() {
        decoded.push(if byte == b'%' {
            let high = bytes
                .next()
                .and_then(hex)
                .ok_or_else(ApiError::bad_request)?;
            let low = bytes
                .next()
                .and_then(hex)
                .ok_or_else(ApiError::bad_request)?;
            high * 16 + low
        } else {
            byte
        });
    }
    let name = String::from_utf8(decoded).map_err(|_| ApiError::bad_request())?;
    if name.len() > MAX_NAME_BYTES || name.chars().any(char::is_control) {
        return Err(ApiError::bad_request());
    }
    Ok(name.replace(
        |character| {
            matches!(
                character,
                '/' | '\\' | '\u{061c}' | '\u{200e}'..='\u{200f}'
                    | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
            )
        },
        "_",
    ))
}

fn hex(byte: u8) -> Option<u8> {
    (byte as char).to_digit(16).map(|digit| digit as u8)
}
