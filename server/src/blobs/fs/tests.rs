use super::*;
use std::{
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    pin::Pin,
    task::{Context, Poll},
};
use tokio::io::{AsyncReadExt, ReadBuf};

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
    let metadata = std::fs::metadata(&directory.0).unwrap();
    let uid = rustix::process::geteuid().as_raw();
    assert_eq!(metadata.uid(), uid);
    let error = validate_directory(&metadata, uid ^ 1).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    assert!(
        error
            .to_string()
            .contains("owned by the server process uid")
    );
}

#[tokio::test]
async fn fs_blob_publication_removes_staging_link_before_directory_sync() {
    let directory = Directory::new();
    let path = directory.0.join(".pending-test");
    let object = directory.0.join("object");
    fs::write(&path, b"complete").await.unwrap();
    let mut pending = PendingFile { path, armed: true };
    pending.publish(object.clone()).await.unwrap();
    assert!(!pending.armed);
    assert_eq!(
        fs::metadata(&pending.path).await.unwrap_err().kind(),
        io::ErrorKind::NotFound
    );
    assert_eq!(fs::metadata(&object).await.unwrap().nlink(), 1);
    assert_eq!(fs::read(object).await.unwrap(), b"complete");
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
