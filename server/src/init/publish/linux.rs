use rustix::{
    fs::{AtFlags, CWD, Mode, OFlags, linkat, openat},
    io::Errno,
};
use std::{fs::File, os::fd::AsRawFd};

use super::{DESTINATION, EXISTS, LINK_ERROR, STAGE_ERROR, write_and_sync};

pub(super) fn publish_unnamed(directory: &File, contents: &[u8]) -> Result<bool, &'static str> {
    let mut file = match openat(
        directory,
        ".",
        OFlags::TMPFILE | OFlags::WRONLY | OFlags::CLOEXEC,
        Mode::RUSR | Mode::WUSR,
    ) {
        Ok(fd) => File::from(fd),
        Err(error) if unavailable(error) => return Ok(false),
        Err(_) => return Err(STAGE_ERROR),
    };
    write_and_sync(&mut file, contents)?;

    // Following our own procfs FD avoids the capability required by AT_EMPTY_PATH.
    let fd = format!("/proc/self/fd/{}", file.as_raw_fd());
    match linkat(CWD, fd, directory, DESTINATION, AtFlags::SYMLINK_FOLLOW) {
        Ok(()) => Ok(true),
        Err(Errno::EXIST) => Err(EXISTS),
        Err(error) if unavailable(error) => Ok(false),
        Err(_) => Err(LINK_ERROR),
    }
}

fn unavailable(error: Errno) -> bool {
    matches!(
        error,
        Errno::OPNOTSUPP
            | Errno::INVAL
            | Errno::ISDIR
            | Errno::NOSYS
            | Errno::NOENT
            | Errno::PERM
            | Errno::ACCESS
            | Errno::XDEV
    )
}
