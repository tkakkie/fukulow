use ring::{
    aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey},
    rand::{SecureRandom, SystemRandom},
};
use serde::{Serialize, de::DeserializeOwned};

use crate::auth::ApiError;

pub(super) fn new_key() -> Result<LessSafeKey, ring::error::Unspecified> {
    let mut bytes = [0; 32];
    SystemRandom::new().fill(&mut bytes)?;
    UnboundKey::new(&AES_256_GCM, &bytes).map(LessSafeKey::new)
}

pub(super) fn encode(
    key: &LessSafeKey,
    scope: &[u8],
    position: &impl Serialize,
) -> Result<String, ApiError> {
    let mut nonce = [0; NONCE_LEN];
    let filled = SystemRandom::new().fill(&mut nonce);
    #[cfg(test)]
    let filled = crate::test_support::FAIL_CURSOR_NONCE
        .try_with(|()| Err(ring::error::Unspecified))
        .unwrap_or(filled);
    filled.map_err(|_| ApiError::internal())?;
    let mut bytes = serde_json::to_vec(position).map_err(|_| ApiError::internal())?;
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce),
        Aad::from(scope),
        &mut bytes,
    )
    .map_err(|_| ApiError::internal())?;
    Ok(nonce
        .into_iter()
        .chain(bytes)
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

pub(super) fn decode<T: DeserializeOwned>(
    key: &LessSafeKey,
    scope: &[u8],
    token: &str,
) -> Option<T> {
    if !(2 * (NONCE_LEN + AES_256_GCM.tag_len())..=512).contains(&token.len())
        || !token.len().is_multiple_of(2)
        || !token.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return None;
    }
    let mut bytes = (0..token.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&token[i..i + 2], 16))
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    let (nonce, bytes) = bytes.split_at_mut(NONCE_LEN);
    let plain = key
        .open_in_place(
            Nonce::try_assume_unique_for_key(nonce).ok()?,
            Aad::from(scope),
            bytes,
        )
        .ok()?;
    serde_json::from_slice(plain).ok()
}
