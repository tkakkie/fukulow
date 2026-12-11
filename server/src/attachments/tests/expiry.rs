use super::*;
use crate::{
    attachments::sweep,
    blobs::BlobStore,
    test_support::{Blocked, Count, wait_blocked},
};
use axum::body::Bytes;
use futures_util::stream;
use std::io;

#[fukulow_test::test]
async fn upload_expiry_fences_a_live_writer_and_spends_the_key(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let client = Uuid::new_v4();
    let (resume, wait) = tokio::sync::oneshot::channel::<()>();
    let stream = stream::once(async move {
        wait.await.unwrap();
        Ok::<_, io::Error>(Bytes::from_static(b"abc"))
    });
    let first = tokio::spawn(f.app.clone().oneshot(f.request(
        client,
        3,
        Body::from_stream(stream),
    )));
    let id = f.wait_uploading(client).await;
    f.expire(id, 1).await;
    let mut cursor = sweep::Cursor::default();
    // Reopening the same directory models an independent process sharing the store.
    let other = Uploads::new(
        FsBlobStore::new(f.directory.0.clone()).await.unwrap(),
        UploadLimits::default(),
    );
    sweep::sweep(&other, &f.pools.app, &mut cursor)
        .await
        .unwrap();
    assert_eq!(f.attachment_count().await, 1);
    assert_eq!(f.balance().await, (3, 0, 3));
    resume.send(()).unwrap();
    denial(
        first.await.unwrap().unwrap(),
        StatusCode::NOT_FOUND,
        "attachment_not_found",
    )
    .await;
    assert_eq!(f.balance().await, (0, 0, 0));
    sweep::sweep(&other, &f.pools.app, &mut cursor)
        .await
        .unwrap();
    assert_eq!(f.attachment_count().await, 0);
    assert!(f.uploads.store.open(f.key(id)).await.is_err());
    denial(
        f.call(f.request(client, 3, Body::from("abc"))).await,
        StatusCode::NOT_FOUND,
        "attachment_not_found",
    )
    .await;
}

#[fukulow_test::test]
async fn upload_replay_waits_for_concurrent_expiry(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let client = Uuid::new_v4();
    let first = f.call(f.request(client, 1, Body::from("x"))).await;
    assert_eq!(first.status(), StatusCode::CREATED);
    let id = body(first).await["id"].as_str().unwrap().parse().unwrap();

    // The replay starts while the previous, unexpired version is still visible.
    let mut expiry = f.pools.admin.begin().await.unwrap();
    sqlx::query("UPDATE attachments SET expires_at_ms=1 WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(id)
        .execute(&mut *expiry)
        .await
        .unwrap();
    let retry = tokio::spawn(f.app.clone().oneshot(f.request(client, 1, Body::empty())));
    wait_blocked(
        &f.pools.admin,
        Blocked::LockQuery("SELECT id, channel_id, content_length%FOR SHARE%"),
        Count::Exactly(1),
        Duration::from_secs(5),
    )
    .await;
    expiry.commit().await.unwrap();
    sweep::sweep(&f.uploads, &f.pools.app, &mut sweep::Cursor::default())
        .await
        .unwrap();
    denial(
        retry.await.unwrap().unwrap(),
        StatusCode::NOT_FOUND,
        "attachment_not_found",
    )
    .await;
    assert_eq!(f.attachment_count().await, 0);
    assert_eq!(f.balance().await, (0, 0, 0));
    assert!(!f.object(id).exists());
}

#[fukulow_test::test]
async fn upload_expiry_is_bounded_and_advances_past_failed_deletion(pool: PgPool) {
    let limits = UploadLimits {
        member_per_minute: 100,
        ..Default::default()
    };
    let f = Fixture::new(pool, limits).await;
    let mut expired = Vec::new();
    for clock in 1..=18 {
        let client = Uuid::new_v4();
        let response = f.call(f.request(client, 1, Body::from("x"))).await;
        assert_eq!(response.status(), StatusCode::CREATED);
        let id = body(response).await["id"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap();
        f.expire(id, clock).await;
        expired.push((client, id));
    }
    let failed = f.object(expired[0].1);
    std::fs::remove_file(&failed).unwrap();
    std::fs::create_dir(&failed).unwrap();
    let mut cursor = sweep::Cursor::default();
    assert!(
        sweep::sweep(&f.uploads, &f.pools.app, &mut cursor)
            .await
            .is_err()
    );
    assert_eq!(f.attachment_count().await, 3);
    assert_eq!(f.balance().await, (0, 3, 3));
    sweep::sweep(&f.uploads, &f.pools.app, &mut cursor)
        .await
        .unwrap();
    assert_eq!(f.attachment_count().await, 1);
    assert_eq!(f.balance().await, (0, 1, 1));
    std::fs::remove_dir(failed).unwrap();
    sweep::sweep(&f.uploads, &f.pools.app, &mut cursor)
        .await
        .unwrap();
    sweep::sweep(&f.uploads, &f.pools.app, &mut cursor)
        .await
        .unwrap();
    assert_eq!(f.attachment_count().await, 0);
    assert_eq!(f.balance().await, (0, 0, 0));
    for (_, id) in &expired {
        assert!(!f.object(*id).exists());
    }
    denial(
        f.call(f.request(expired[0].0, 1, Body::from("x"))).await,
        StatusCode::NOT_FOUND,
        "attachment_not_found",
    )
    .await;
}
