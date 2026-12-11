use super::{BlobKey, BlobStore};
use std::{io, path::PathBuf};
use tokio::{
    fs::{self, File},
    io::{AsyncRead, AsyncWriteExt},
};
use uuid::Uuid;

#[derive(Clone)]
pub struct FsBlobStore {
    root: PathBuf,
}

impl FsBlobStore {
    /// The directory must be controlled exclusively by the app operator.
    pub async fn new(root: PathBuf) -> io::Result<Self> {
        let root = fs::canonicalize(root).await?;
        if !fs::metadata(&root).await?.is_dir() {
            return Err(io::ErrorKind::NotADirectory.into());
        }
        Ok(Self { root })
    }

    fn object_path(&self, key: BlobKey) -> PathBuf {
        self.root
            .join(format!("{}-{}", key.organization_id, key.attachment_id))
    }
}

impl BlobStore for FsBlobStore {
    type Reader = File;

    async fn put(
        &self,
        key: BlobKey,
        source: &mut (dyn AsyncRead + Unpin + Send),
    ) -> io::Result<()> {
        let pending = self.root.join(format!(".pending-{}", Uuid::new_v4()));
        let (mut file, pending) = tokio::task::spawn_blocking(move || {
            use std::os::unix::fs::OpenOptionsExt;
            let file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&pending)?;
            Ok::<_, io::Error>((File::from_std(file), PendingFile(pending)))
        })
        .await??;
        tokio::io::copy(source, &mut file).await?;
        file.flush().await?;
        file.sync_all().await?;
        // A same-directory hard link publishes atomically without overwriting.
        fs::hard_link(&pending.0, self.object_path(key)).await?;
        File::open(&self.root).await?.sync_all().await
    }

    async fn open(&self, key: BlobKey) -> io::Result<File> {
        File::open(self.object_path(key)).await
    }
}

struct PendingFile(PathBuf);

impl Drop for PendingFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[cfg(test)]
mod tests;
