use axum::http::StatusCode;
use rand::{TryRng, rngs::SysRng};

use super::ApiError;

pub(super) fn fill_random(bytes: &mut [u8]) -> Result<(), ApiError> {
    SysRng
        .try_fill_bytes(bytes)
        .map_err(|_| ApiError(StatusCode::INTERNAL_SERVER_ERROR, "internal error", None))
}
