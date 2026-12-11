use super::*;
use std::{
    os::unix::fs::{DirBuilderExt, PermissionsExt, symlink},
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
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&path)
            .unwrap();
        Self(path)
    }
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

#[test]
fn fs_blob_rejects_a_directory_owned_by_another_uid() {
    let directory = Directory::new();
    let fd = open_directory(&directory.0).unwrap();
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
}

#[cfg(target_os = "linux")]
async fn assert_rejects_acl(name: &str) {
    use rustix::{fs::XattrFlags, io::Errno};

    let directory = Directory::new();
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
    match rustix::fs::setxattr(&directory.0, name, &acl, XattrFlags::empty()) {
        Err(Errno::OPNOTSUPP) => {
            eprintln!("Skipping {name}: the test filesystem cannot set POSIX ACL xattrs");
            return;
        }
        result => result.unwrap(),
    }
    let fd = open_directory(&directory.0).unwrap();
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
    assert_rejects_acl("system.posix_acl_access").await;
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn fs_blob_rejects_a_posix_default_acl() {
    assert_rejects_acl("system.posix_acl_default").await;
}

fn stage(directory: &Directory, body: &[u8]) -> (PendingFile, PathBuf) {
    use std::io::Write;

    let (mut file, pending) = PendingFile::create(&directory.0).unwrap();
    file.write_all(body).unwrap();
    file.sync_all().unwrap();
    let path = std::fs::read_dir(&directory.0)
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
    let (pending, path) = stage(&directory, b"complete");
    let object = directory.0.join("object");
    pending
        .publish(&object, |path| std::fs::remove_file(path))
        .unwrap();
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
        .publish(&object, |staging_path| {
            assert_eq!(staging_path, path);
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
    let partial = directory.0.join(format!(".pending-{}", Uuid::new_v4()));
    let published = directory.0.join(format!(".pending-{}", Uuid::new_v4()));
    let unrelated = directory.0.join(".pending-unrelated");
    let nonstandard_uuid = directory
        .0
        .join(".pending-00000000-0000-4000-0000-000000000000");
    let nested = directory.0.join(format!(".pending-{}", Uuid::new_v4()));
    let link = directory.0.join(format!(".pending-{}", Uuid::new_v4()));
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
async fn fs_blob_open_does_not_sweep_an_active_upload() {
    let directory = Directory::new();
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
    assert_eq!(std::fs::read_dir(&directory.0).unwrap().count(), 2);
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
    assert_eq!(std::fs::read_dir(&directory.0).unwrap().count(), 0);
}
