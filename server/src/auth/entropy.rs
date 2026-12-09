//! Prepares random credential material.

use rand::{TryRng, rngs::SysRng};
use sha2::{Digest, Sha256};

use super::ApiError;

#[cfg(test)]
type Fill = dyn Fn(&mut [u8]) -> Result<(), ApiError> + Send + Sync;

#[derive(Clone, Default)]
pub(crate) struct Entropy {
    #[cfg(test)]
    fill: Option<std::sync::Arc<Fill>>,
}

impl Entropy {
    #[cfg(test)]
    pub(super) fn new(
        fill: impl Fn(&mut [u8]) -> Result<(), ApiError> + Send + Sync + 'static,
    ) -> Self {
        Self {
            fill: Some(std::sync::Arc::new(fill)),
        }
    }

    pub(super) fn fill(&self, bytes: &mut [u8]) -> Result<(), ApiError> {
        #[cfg(test)]
        if let Some(fill) = &self.fill {
            return fill(bytes);
        }
        SysRng
            .try_fill_bytes(bytes)
            .map_err(|_| ApiError::internal())
    }
}

pub(super) fn generate_token(entropy: &Entropy) -> Result<String, ApiError> {
    let mut random = [0u8; 32];
    entropy.fill(&mut random)?;
    Ok(random.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub(super) fn hash_token(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}
