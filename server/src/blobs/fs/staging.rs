use super::{STAGING_DIRECTORY, open_directory};
use rustix::{
    fs::{AtFlags, CWD, Dir, FileType, Mode, OFlags, linkat, openat, statat, unlinkat},
    io::Errno,
};
use std::{
    fs::{File, TryLockError},
    io,
    path::Path,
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
    // Only uploads populate this directory, so each sweep shrinks the orphan backlog.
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
    name: String,
    root_directory: File,
    staging_directory: File,
    armed: bool,
}

impl PendingFile {
    pub(super) fn create(root: &Path) -> io::Result<(File, Self)> {
        let root_directory = open_directory(CWD, root)?;
        let staging_directory = open_directory(&root_directory, STAGING_DIRECTORY)?;
        staging_directory.lock_shared()?;
        let name = format!("{PREFIX}{}", Uuid::new_v4());
        let file = openat(
            &staging_directory,
            name.as_str(),
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        )?;
        Ok((
            file.into(),
            Self {
                name,
                root_directory,
                staging_directory,
                armed: true,
            },
        ))
    }

    pub(super) fn publish(
        mut self,
        destination: &str,
        remove: impl FnOnce(&Self) -> io::Result<()>,
    ) -> io::Result<()> {
        // The hard link publishes atomically without overwriting.
        linkat(
            &self.staging_directory,
            self.name.as_str(),
            &self.root_directory,
            destination,
            AtFlags::empty(),
        )?;
        self.armed = false;
        let removed = remove(&self).is_ok();
        self.root_directory.sync_all()?;
        // The blob is durable here; a lost staging unlink only leaves an orphan for the sweep.
        if !removed || self.staging_directory.sync_all().is_err() {
            log_cleanup_failure();
        }
        Ok(())
    }

    pub(super) fn unlink(&self) -> io::Result<()> {
        Ok(unlinkat(
            &self.staging_directory,
            self.name.as_str(),
            AtFlags::empty(),
        )?)
    }
}

impl Drop for PendingFile {
    fn drop(&mut self) {
        if self.armed {
            let _ = self.unlink();
        }
    }
}

fn log_cleanup_failure() {
    tracing::warn!(target: "fukulow", parent: None, event = "blob_staging_cleanup_failed");
}
