//! Prepares random credential material.

use axum::http::StatusCode;
use rand::{TryRng, rngs::SysRng};
use sha2::{Digest, Sha256};

use super::ApiError;

pub(super) fn fill_random(bytes: &mut [u8]) -> Result<(), ApiError> {
    SysRng
        .try_fill_bytes(bytes)
        .map_err(|_| ApiError(StatusCode::INTERNAL_SERVER_ERROR, "internal error", None))
}

pub(super) fn generate_token(
    entropy: impl FnOnce(&mut [u8]) -> Result<(), ApiError>,
) -> Result<String, ApiError> {
    let mut random = [0u8; 32];
    entropy(&mut random)?;
    Ok(random.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub(super) fn hash_token(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}
