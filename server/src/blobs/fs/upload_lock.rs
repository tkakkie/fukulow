use super::{FsBlobStore, open_directory};
use rustix::fs::{CWD, Mode, OFlags, openat};
use std::{fs::File, fs::TryLockError, io};
use uuid::Uuid;

impl FsBlobStore {
    /// A fixed set of locks fences publication against expiry across processes
    /// sharing this store, even if a database connection is lost.
    pub(crate) async fn try_upload_lock(&self, id: Uuid) -> io::Result<Option<File>> {
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            let directory = open_directory(CWD, &root)?;
            let shard = u16::from_be_bytes([id.as_bytes()[0], id.as_bytes()[1]]) % 256;
            let name = format!(".upload-lock-{shard:02x}");
            let lock = File::from(openat(
                directory,
                name.as_str(),
                OFlags::RDWR | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::RUSR | Mode::WUSR,
            )?);
            if !lock.metadata()?.is_file() {
                return Err(io::Error::other("Invalid blob upload lock"));
            }
            match lock.try_lock() {
                Ok(()) => Ok(Some(lock)),
                Err(TryLockError::WouldBlock) => Ok(None),
                Err(TryLockError::Error(error)) => Err(error),
            }
        })
        .await?
    }
}
