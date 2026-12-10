use std::{
    fs::{self, File, OpenOptions, Permissions},
    io::{self, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
};

#[cfg(target_os = "linux")]
mod linux;

const DESTINATION: &str = ".env";
const STAGING: &str = ".env.init";
const EXISTS: &str = ".env already exists; review it or run init in a different directory";
const STAGED: &str = ".env.init exists; after confirming no init is running, remove .env.init and retry if .env is absent";
const STAGE_ERROR: &str = "Cannot stage .env; check directory permissions and disk space";
const LINK_ERROR: &str = "Cannot publish .env; check directory permissions and hard-link support";

pub(super) fn env_file(contents: &[u8]) -> Result<(), &'static str> {
    check_absent(STAGING, STAGED)?;
    check_absent(DESTINATION, EXISTS)?;
    let directory = File::open(".")
        .map_err(|_| "Cannot open the current directory; check directory permissions")?;
    #[cfg(target_os = "linux")]
    if linux::publish_unnamed(&directory, contents)? {
        return sync_directory(&directory);
    }
    publish_named(&directory, contents)
}

fn publish_named(directory: &File, contents: &[u8]) -> Result<(), &'static str> {
    // A fixed create-new name makes interrupted staging discoverable and also
    // fences concurrent init attempts. Never remove a stage another run owns.
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(STAGING)
        .map_err(|error| match error.kind() {
            io::ErrorKind::AlreadyExists => STAGED,
            _ => STAGE_ERROR,
        })?;
    let result = write_and_sync(&mut file, contents).and_then(|()| {
        // The destination can appear after preflight. Linking never replaces it.
        fs::hard_link(STAGING, DESTINATION).map_err(|error| match error.kind() {
            io::ErrorKind::AlreadyExists => EXISTS,
            _ => LINK_ERROR,
        })
    });
    let cleanup = fs::remove_file(STAGING);
    let sync = sync_directory(directory);
    cleanup.map_err(|_| {
        "Cannot remove .env.init; check directory permissions and inspect whether .env exists before retrying"
    })?;
    sync?;
    result
}

fn write_and_sync(file: &mut File, contents: &[u8]) -> Result<(), &'static str> {
    file.set_permissions(Permissions::from_mode(0o600))
        .and_then(|()| file.write_all(contents))
        .and_then(|()| file.sync_all())
        .map_err(|_| "Cannot write .env; check file permissions and disk space")
}

fn sync_directory(directory: &File) -> Result<(), &'static str> {
    directory.sync_all().map_err(|_| {
        "Cannot sync the current directory; check filesystem support and inspect whether .env exists before retrying"
    })
}

fn check_absent(path: &str, exists: &'static str) -> Result<(), &'static str> {
    match fs::symlink_metadata(path) {
        Ok(_) => Err(exists),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("Cannot inspect the current directory; check directory permissions"),
    }
}
