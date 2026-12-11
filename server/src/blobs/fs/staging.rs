use super::open_directory;
use rustix::{
    fs::{AtFlags, Dir, FileType, statat, unlinkat},
    io::Errno,
};
use std::{
    fs::{self, File, TryLockError},
    io,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
};
use uuid::{Uuid, Variant, Version};

const PREFIX: &str = ".pending-";
const SWEEP_LIMIT: usize = 4096;

pub(super) fn sweep(directory: &File) -> io::Result<()> {
    // A second process can open the store while an upload is still staging.
    match directory.try_lock() {
        Ok(()) => {}
        Err(TryLockError::WouldBlock) => return Ok(()),
        Err(TryLockError::Error(error)) => return Err(error),
    }

    let mut removed = false;
    for entry in Dir::read_from(directory)?.take(SWEEP_LIMIT) {
        let entry = entry?;
        let name = entry.file_name();
        let Some(suffix) = name
            .to_str()
            .ok()
            .and_then(|name| name.strip_prefix(PREFIX))
        else {
            continue;
        };
        let Ok(uuid) = Uuid::try_parse(suffix) else {
            continue;
        };
        if uuid.get_version() != Some(Version::Random)
            || uuid.get_variant() != Variant::RFC4122
            || uuid.hyphenated().encode_lower(&mut Uuid::encode_buffer()) != suffix
        {
            continue;
        }
        match statat(directory, name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(stat) if FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile => {}
            Ok(_) | Err(Errno::NOENT) => continue,
            Err(error) => return Err(error.into()),
        }
        match unlinkat(directory, name, AtFlags::empty()) {
            Ok(()) => removed = true,
            Err(Errno::NOENT) => {}
            Err(_) => log_cleanup_failure(),
        }
    }
    if removed {
        directory.sync_all()?;
    }
    Ok(())
}

pub(super) struct PendingFile {
    path: PathBuf,
    directory: File,
    armed: bool,
}

impl PendingFile {
    pub(super) fn create(root: &Path) -> io::Result<(File, Self)> {
        let directory = open_directory(root)?;
        directory.lock_shared()?;
        let path = root.join(format!("{PREFIX}{}", Uuid::new_v4()));
        let file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        Ok((
            file,
            Self {
                path,
                directory,
                armed: true,
            },
        ))
    }

    pub(super) fn publish(
        mut self,
        destination: &Path,
        remove: impl FnOnce(&Path) -> io::Result<()>,
    ) -> io::Result<()> {
        // A same-directory hard link publishes atomically without overwriting.
        fs::hard_link(&self.path, destination)?;
        self.armed = false;
        if remove(&self.path).is_err() {
            log_cleanup_failure();
        }
        self.directory.sync_all()
    }
}

impl Drop for PendingFile {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn log_cleanup_failure() {
    tracing::warn!(target: "fukulow", parent: None, event = "blob_staging_cleanup_failed");
}
