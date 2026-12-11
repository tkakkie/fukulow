use super::{BlobKey, BlobStore};
use std::{
    fs::File as StdFile,
    io,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};
use tokio::{
    fs::File,
    io::{AsyncRead, AsyncWriteExt},
};

mod staging;
use staging::PendingFile;

#[derive(Clone)]
pub struct FsBlobStore {
    root: PathBuf,
}

impl FsBlobStore {
    /// The directory must be controlled exclusively by the app operator.
    pub async fn new(root: PathBuf) -> io::Result<Self> {
        tokio::task::spawn_blocking(move || {
            let root = std::fs::canonicalize(root)?;
            let directory = open_directory(&root)?;
            validate_directory(&directory, rustix::process::geteuid().as_raw())?;
            staging::sweep(&directory)?;
            Ok(Self { root })
        })
        .await?
    }

    fn object_path(&self, key: BlobKey) -> PathBuf {
        self.root
            .join(format!("{}-{}", key.organization_id, key.attachment_id))
    }
}

fn open_directory(path: &Path) -> io::Result<StdFile> {
    use rustix::fs::{Mode, OFlags, open};

    Ok(open(
        path,
        OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )?
    .into())
}

fn validate_directory(directory: &StdFile, uid: u32) -> io::Result<()> {
    let metadata = directory.metadata()?;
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
    // Other Unix targets retain the owner and mode checks only.
    #[cfg(target_os = "linux")]
    for name in ["system.posix_acl_access", "system.posix_acl_default"] {
        match rustix::fs::fgetxattr_query(directory, name) {
            Err(rustix::io::Errno::NODATA) => {}
            Ok(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "The directory must not have a POSIX ACL",
                ));
            }
            Err(error) => return Err(error.into()),
        }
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
        let root = self.root.clone();
        let (file, pending) =
            tokio::task::spawn_blocking(move || PendingFile::create(&root)).await??;
        let mut file = File::from_std(file);
        tokio::io::copy(source, &mut file).await?;
        file.flush().await?;
        file.sync_all().await?;
        let destination = self.object_path(key);
        tokio::task::spawn_blocking(move || {
            pending.publish(&destination, |path| std::fs::remove_file(path))
        })
        .await?
    }

    async fn open(&self, key: BlobKey) -> io::Result<File> {
        File::open(self.object_path(key)).await
    }
}

#[cfg(test)]
mod tests;
