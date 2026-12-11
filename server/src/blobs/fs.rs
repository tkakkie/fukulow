use super::{BlobKey, BlobStore};
use std::{
    fs::Metadata,
    io,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::PathBuf,
};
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
        validate_directory(
            &fs::metadata(&root).await?,
            rustix::process::geteuid().as_raw(),
        )?;
        Ok(Self { root })
    }

    fn object_path(&self, key: BlobKey) -> PathBuf {
        self.root
            .join(format!("{}-{}", key.organization_id, key.attachment_id))
    }
}

fn validate_directory(metadata: &Metadata, uid: u32) -> io::Result<()> {
    if !metadata.is_dir() {
        return Err(io::ErrorKind::NotADirectory.into());
    }
    if metadata.uid() != uid {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "The directory must be owned by the server process uid",
        ));
    }
    if metadata.mode() & 0o077 != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "The directory must grant no permissions to group or other users",
        ));
    }
    Ok(())
}

impl BlobStore for FsBlobStore {
    type Reader = File;

    async fn put(
        &self,
        key: BlobKey,
        source: &mut (dyn AsyncRead + Unpin + Send),
    ) -> io::Result<()> {
        let path = self.root.join(format!(".pending-{}", Uuid::new_v4()));
        let (mut file, mut pending) = tokio::task::spawn_blocking(move || {
            let file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)?;
            let pending = PendingFile { path, armed: true };
            Ok::<_, io::Error>((File::from_std(file), pending))
        })
        .await??;
        tokio::io::copy(source, &mut file).await?;
        file.flush().await?;
        file.sync_all().await?;
        pending.publish(self.object_path(key)).await?;
        File::open(&self.root).await?.sync_all().await
    }

    async fn open(&self, key: BlobKey) -> io::Result<File> {
        File::open(self.object_path(key)).await
    }
}

struct PendingFile {
    path: PathBuf,
    armed: bool,
}

impl PendingFile {
    async fn publish(&mut self, destination: PathBuf) -> io::Result<()> {
        // A same-directory hard link publishes atomically without overwriting.
        fs::hard_link(&self.path, destination).await?;
        fs::remove_file(&self.path).await?;
        self.armed = false;
        Ok(())
    }
}

impl Drop for PendingFile {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

#[cfg(test)]
mod tests;
