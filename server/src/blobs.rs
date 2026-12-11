use std::{future::Future, io};
use tokio::io::AsyncRead;
use uuid::Uuid;

pub mod fs;

#[derive(Clone, Copy)]
pub struct BlobKey {
    pub organization_id: Uuid,
    pub attachment_id: Uuid,
}

pub trait BlobStore: Send + Sync {
    type Reader: AsyncRead + Unpin + Send;

    /// Publish a complete object at a fresh key, preserving any existing object.
    fn put(
        &self,
        key: BlobKey,
        source: &mut (dyn AsyncRead + Unpin + Send),
    ) -> impl Future<Output = io::Result<()>> + Send;

    /// Remove a local object durably. An absent key is already deleted.
    fn delete(&self, key: BlobKey) -> impl Future<Output = io::Result<()>> + Send;

    fn open(&self, key: BlobKey) -> impl Future<Output = io::Result<Self::Reader>> + Send;
}
