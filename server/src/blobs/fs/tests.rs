use super::*;
use std::{
    os::unix::fs::{DirBuilderExt, PermissionsExt, symlink},
    path::Path,
    pin::Pin,
    task::{Context, Poll},
};
use tokio::{
    fs,
    io::{AsyncReadExt, ReadBuf},
};
use uuid::Uuid;

struct Directory(PathBuf);

impl Directory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
        create_private_directory(&path);
        Self(path)
    }

    fn staging_path(&self) -> PathBuf {
        self.0.join(STAGING_DIRECTORY)
    }

    fn create_staging(&self) -> PathBuf {
        let path = self.staging_path();
        create_private_directory(&path);
        path
    }
}

fn create_private_directory(path: &Path) {
    std::fs::DirBuilder::new().mode(0o700).create(path).unwrap();
}

impl Drop for Directory {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}

fn key() -> BlobKey {
    BlobKey {
        organization_id: Uuid::new_v4(),
        attachment_id: Uuid::new_v4(),
    }
}

#[tokio::test]
async fn fs_blob_rejects_every_group_or_other_permission_bit() {
    let directory = Directory::new();
    for bit in [0o040, 0o020, 0o010, 0o004, 0o002, 0o001] {
        fs::set_permissions(&directory.0, std::fs::Permissions::from_mode(0o700 | bit))
            .await
            .unwrap();
        let Err(error) = FsBlobStore::new(directory.0.clone()).await else {
            panic!("accepted group or other permission bit {bit:o}");
        };
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    }
}

#[tokio::test]
async fn fs_blob_rejects_a_staging_directory_with_group_access() {
    let directory = Directory::new();
    fs::set_permissions(
        directory.create_staging(),
        std::fs::Permissions::from_mode(0o750),
    )
    .await
    .unwrap();
    let Err(error) = FsBlobStore::new(directory.0.clone()).await else {
        panic!("accepted a staging directory with group access");
    };
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
}

#[tokio::test]
async fn fs_blob_rejects_a_staging_directory_symlink() {
    let directory = Directory::new();
    let target = Directory::new();
    symlink(&target.0, directory.staging_path()).unwrap();

    assert!(FsBlobStore::new(directory.0.clone()).await.is_err());
}

#[test]
fn fs_blob_rejects_a_directory_owned_by_another_uid() {
    let directory = Directory::new();
    let fd = open_directory(CWD, &directory.0).unwrap();
    let uid = rustix::process::geteuid().as_raw();
    assert_eq!(fd.metadata().unwrap().uid(), uid);
    let error = validate_directory(&fd, uid ^ 1).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    assert!(
        error
            .to_string()
            .contains("owned by the server process uid")
    );
}

#[tokio::test]
async fn fs_blob_accepts_a_private_directory_without_an_acl() {
    let directory = Directory::new();
    FsBlobStore::new(directory.0.clone()).await.unwrap();
    let staging = std::fs::metadata(directory.staging_path()).unwrap();
    assert!(staging.is_dir());
    assert_eq!(staging.mode() & 0o777, 0o700);
}

#[cfg(target_os = "linux")]
async fn assert_rejects_acl(name: &str, staging: bool) {
    use rustix::{fs::XattrFlags, io::Errno};

    let directory = Directory::new();
    let path = if staging {
        directory.create_staging()
    } else {
        directory.0.clone()
    };
    // Linux ACL v2 with a named user's read permission masked off, preserving mode 0700.
    let mut acl = 2_u32.to_le_bytes().to_vec();
    for (tag, perms, id) in [
        (0x01_u16, 7_u16, u32::MAX),
        (0x02, 4, 65534),
        (0x04, 0, u32::MAX),
        (0x10, 0, u32::MAX),
        (0x20, 0, u32::MAX),
    ] {
        acl.extend(tag.to_le_bytes());
        acl.extend(perms.to_le_bytes());
        acl.extend(id.to_le_bytes());
    }
    match rustix::fs::setxattr(&path, name, &acl, XattrFlags::empty()) {
        Err(Errno::OPNOTSUPP) => {
            eprintln!("Skipping {name}: the test filesystem cannot set POSIX ACL xattrs");
            return;
        }
        result => result.unwrap(),
    }
    let fd = open_directory(CWD, &path).unwrap();
    assert_eq!(fd.metadata().unwrap().mode() & 0o777, 0o700);
    assert!(rustix::fs::fgetxattr_query(&fd, name).is_ok());
    let Err(error) = FsBlobStore::new(directory.0.clone()).await else {
        panic!("accepted directory with {name}");
    };
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    assert_eq!(error.to_string(), "The directory must not have a POSIX ACL");
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn fs_blob_rejects_a_posix_access_acl() {
    assert_rejects_acl("system.posix_acl_access", false).await;
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn fs_blob_rejects_a_posix_default_acl() {
    assert_rejects_acl("system.posix_acl_default", false).await;
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn fs_blob_rejects_a_staging_directory_with_posix_access_acl() {
    assert_rejects_acl("system.posix_acl_access", true).await;
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn fs_blob_rejects_a_staging_directory_with_posix_default_acl() {
    assert_rejects_acl("system.posix_acl_default", true).await;
}

fn stage(directory: &Directory, body: &[u8]) -> (PendingFile, PathBuf) {
    use std::io::Write;

    let (mut file, pending) = PendingFile::create(&directory.0).unwrap();
    file.write_all(body).unwrap();
    file.sync_all().unwrap();
    let path = std::fs::read_dir(directory.staging_path())
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    (pending, path)
}

#[tokio::test]
async fn fs_blob_publication_removes_staging_link_before_directory_sync() {
    let directory = Directory::new();
    FsBlobStore::new(directory.0.clone()).await.unwrap();
    let (pending, path) = stage(&directory, b"complete");
    let name = object_name(key());
    let object = directory.0.join(&name);
    pending.publish(&name, PendingFile::unlink).unwrap();
    assert_eq!(
        fs::metadata(&path).await.unwrap_err().kind(),
        io::ErrorKind::NotFound
    );
    assert_eq!(fs::metadata(&object).await.unwrap().nlink(), 1);
    assert_eq!(fs::read(object).await.unwrap(), b"complete");
}

#[tokio::test]
async fn fs_blob_publication_succeeds_when_staging_unlink_fails() {
    let directory = Directory::new();
    let store = FsBlobStore::new(directory.0.clone()).await.unwrap();
    let key = key();
    let (pending, path) = stage(&directory, b"complete");
    let object = store.object_path(key);
    pending
        .publish(&object_name(key), |_| {
            assert_eq!(std::fs::metadata(&path).unwrap().nlink(), 2);
            assert_eq!(std::fs::metadata(&object).unwrap().nlink(), 2);
            Err(io::ErrorKind::PermissionDenied.into())
        })
        .unwrap();
    assert_eq!(fs::metadata(&path).await.unwrap().nlink(), 2);
    assert_eq!(fs::read(object).await.unwrap(), b"complete");
}

#[tokio::test]
async fn fs_blob_open_sweeps_only_staging_files() {
    let directory = Directory::new();
    let store = FsBlobStore::new(directory.0.clone()).await.unwrap();
    let key = key();
    let object = store.object_path(key);
    store.put(key, &mut &b"complete"[..]).await.unwrap();
    let staging = directory.staging_path();
    let partial = staging.join(format!(".pending-{}", Uuid::new_v4()));
    let published = staging.join(format!(".pending-{}", Uuid::new_v4()));
    let unrelated = staging.join(".pending-unrelated");
    let nonstandard_uuid = staging.join(".pending-00000000-0000-4000-0000-000000000000");
    let nested = staging.join(format!(".pending-{}", Uuid::new_v4()));
    let link = staging.join(format!(".pending-{}", Uuid::new_v4()));
    std::fs::write(&partial, b"partial").unwrap();
    std::fs::hard_link(&object, &published).unwrap();
    std::fs::write(&unrelated, b"unrelated").unwrap();
    std::fs::write(&nonstandard_uuid, b"unrelated").unwrap();
    std::fs::create_dir(&nested).unwrap();
    symlink(&object, &link).unwrap();

    FsBlobStore::new(directory.0.clone()).await.unwrap();

    for removed in [partial, published] {
        assert_eq!(
            std::fs::metadata(removed).unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
    }
    assert_eq!(std::fs::read(&object).unwrap(), b"complete");
    assert_eq!(std::fs::metadata(&object).unwrap().nlink(), 1);
    assert_eq!(std::fs::read(unrelated).unwrap(), b"unrelated");
    assert_eq!(std::fs::read(nonstandard_uuid).unwrap(), b"unrelated");
    assert!(nested.is_dir());
    assert_eq!(std::fs::read_link(link).unwrap(), object);
}

#[tokio::test]
async fn fs_blob_open_sweeps_orphans_past_many_published_objects() {
    let directory = Directory::new();
    let objects: Vec<_> = (0..4100)
        .map(|_| directory.0.join(object_name(key())))
        .collect();
    for object in &objects {
        std::fs::write(object, b"published").unwrap();
    }
    let orphan = directory
        .create_staging()
        .join(format!(".pending-{}", Uuid::new_v4()));
    std::fs::write(&orphan, b"partial").unwrap();

    FsBlobStore::new(directory.0.clone()).await.unwrap();

    assert_eq!(
        std::fs::metadata(orphan).unwrap_err().kind(),
        io::ErrorKind::NotFound
    );
    for object in objects {
        assert_eq!(std::fs::read(object).unwrap(), b"published");
    }
}

#[tokio::test]
async fn fs_blob_open_drains_more_orphans_than_one_sweep_examines() {
    const ORPHANS: usize = 4100;
    let directory = Directory::new();
    let staging = directory.create_staging();
    for _ in 0..ORPHANS {
        std::fs::File::create(staging.join(format!(".pending-{}", Uuid::new_v4()))).unwrap();
    }

    FsBlobStore::new(directory.0.clone()).await.unwrap();
    let remaining = std::fs::read_dir(&staging).unwrap().count();
    // The 4,096 entry budget includes "." and "..".
    assert!(
        (1..=ORPHANS - 4094).contains(&remaining),
        "{remaining} orphans remain"
    );

    FsBlobStore::new(directory.0.clone()).await.unwrap();
    assert_eq!(std::fs::read_dir(&staging).unwrap().count(), 0);
}

#[tokio::test]
async fn fs_blob_open_does_not_sweep_an_active_upload() {
    let directory = Directory::new();
    FsBlobStore::new(directory.0.clone()).await.unwrap();
    let (pending, path) = stage(&directory, b"in progress");
    FsBlobStore::new(directory.0.clone()).await.unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), b"in progress");
    drop(pending);
}

#[tokio::test]
async fn fs_blob_keys_scope_objects_and_never_overwrite() {
    let directory = Directory::new();
    let store = FsBlobStore::new(directory.0.clone()).await.unwrap();
    let first = key();
    let second = BlobKey {
        organization_id: Uuid::new_v4(),
        ..first
    };
    store.put(first, &mut &b"first"[..]).await.unwrap();
    assert_eq!(
        store.open(second).await.unwrap_err().kind(),
        io::ErrorKind::NotFound
    );
    store.put(second, &mut &b"second"[..]).await.unwrap();
    assert_eq!(
        store
            .put(first, &mut &b"overwrite"[..])
            .await
            .unwrap_err()
            .kind(),
        io::ErrorKind::AlreadyExists
    );
    for (key, expected) in [(first, "first"), (second, "second")] {
        let mut body = String::new();
        store
            .open(key)
            .await
            .unwrap()
            .read_to_string(&mut body)
            .await
            .unwrap();
        assert_eq!(body, expected);
    }
    assert_eq!(std::fs::read_dir(&directory.0).unwrap().count(), 3);
    assert_eq!(
        std::fs::read_dir(directory.staging_path()).unwrap().count(),
        0
    );
}

struct FailingReader(bool);

impl AsyncRead for FailingReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        _: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.0 {
            return Poll::Ready(Err(io::Error::other("injected read error")));
        }
        self.0 = true;
        buf.put_slice(b"partial");
        Poll::Ready(Ok(()))
    }
}

#[tokio::test]
async fn fs_blob_failed_copy_leaves_no_readable_object_or_staging_file() {
    let directory = Directory::new();
    let store = FsBlobStore::new(directory.0.clone()).await.unwrap();
    let key = key();
    assert!(store.put(key, &mut FailingReader(false)).await.is_err());
    assert_eq!(
        store.open(key).await.unwrap_err().kind(),
        io::ErrorKind::NotFound
    );
    assert_eq!(std::fs::read_dir(&directory.0).unwrap().count(), 1);
    assert_eq!(
        std::fs::read_dir(directory.staging_path()).unwrap().count(),
        0
    );
}
