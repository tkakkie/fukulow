use super::{BlobKey, BlobStore};
use rustix::{
    fs::{CWD, Mode, OFlags, mkdirat, openat},
    io::Errno,
};
use std::{
    fs::{File as StdFile, Metadata},
    io,
    os::{fd::AsFd, unix::fs::MetadataExt},
    path::PathBuf,
};
use tokio::{
    fs::File,
    io::{AsyncRead, AsyncWriteExt},
};

mod staging;
mod upload_lock;
use staging::PendingFile;

const STAGING_DIRECTORY: &str = ".staging";

#[derive(Clone)]
pub struct FsBlobStore {
    root: PathBuf,
    #[cfg(test)]
    before_open: Option<std::sync::Arc<dyn Fn() + Send + Sync>>,
}

impl FsBlobStore {
    #[cfg(test)]
    fn object_path(&self, key: BlobKey) -> PathBuf {
        self.root.join(object_name(key))
    }

    #[cfg(test)]
    pub(crate) fn stall_open_for_test(&mut self, before_open: impl Fn() + Send + Sync + 'static) {
        self.before_open = Some(std::sync::Arc::new(before_open));
    }

    /// The directory must be controlled exclusively by the app operator.
    pub async fn new(root: PathBuf) -> io::Result<Self> {
        tokio::task::spawn_blocking(move || {
            let root = std::fs::canonicalize(root)?;
            let directory = open_directory(CWD, &root)?;
            let uid = rustix::process::geteuid().as_raw();
            let root_metadata = validate_directory(&directory, uid)?;
            match mkdirat(&directory, STAGING_DIRECTORY, Mode::RWXU) {
                Ok(()) | Err(Errno::EXIST) => {}
                Err(error) => return Err(error.into()),
            }
            let staging_directory = open_directory(&directory, STAGING_DIRECTORY)?;
            let staging_metadata = validate_directory(&staging_directory, uid)?;
            if staging_metadata.dev() != root_metadata.dev() {
                return Err(io::Error::new(
                    io::ErrorKind::CrossesDevices,
                    "The staging directory must be on the same device as the blob root",
                ));
            }
            staging::sweep(&staging_directory)?;
            Ok(Self {
                root,
                #[cfg(test)]
                before_open: None,
            })
        })
        .await?
    }
}

fn object_name(key: BlobKey) -> String {
    format!("{}-{}", key.organization_id, key.attachment_id)
}

fn open_directory(parent: impl AsFd, path: impl rustix::path::Arg) -> io::Result<StdFile> {
    Ok(openat(
        parent,
        path,
        OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )?
    .into())
}

fn validate_directory(directory: &StdFile, uid: u32) -> io::Result<Metadata> {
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
    Ok(metadata)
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
        let destination = object_name(key);
        tokio::task::spawn_blocking(move || pending.publish(&destination, PendingFile::unlink))
            .await?
    }

    async fn delete(&self, key: BlobKey) -> io::Result<()> {
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            use rustix::fs::{AtFlags, unlinkat};
            let directory = open_directory(CWD, root)?;
            match unlinkat(&directory, object_name(key), AtFlags::empty()) {
                Ok(()) | Err(Errno::NOENT) => directory.sync_all(),
                Err(error) => Err(error.into()),
            }
        })
        .await?
    }

    async fn open(&self, key: BlobKey) -> io::Result<File> {
        let root = self.root.clone();
        #[cfg(test)]
        let before_open = self.before_open.clone();
        tokio::task::spawn_blocking(move || {
            #[cfg(test)]
            if let Some(before_open) = before_open {
                before_open();
            }
            let directory = open_directory(CWD, root)?;
            // A damaged volume may contain a symlink or FIFO at an object key.
            let object = openat(
                &directory,
                object_name(key),
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
                Mode::empty(),
            )?;
            Ok(File::from_std(object.into()))
        })
        .await?
    }
}

#[cfg(test)]
mod tests;
