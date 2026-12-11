use super::*;
use crate::{
    attachments::{Removal, expiry_rows, sweep},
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
    denial(
        f.call(f.request(client, 3, Body::empty())).await,
        StatusCode::NOT_FOUND,
        "attachment_not_found",
    )
    .await;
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
    assert_eq!(f.assert_abandoned(client, "expired").await, id);
    assert!(f.uploads.store.open(f.key(id)).await.is_err());
    for length in [3, 4] {
        denial(
            f.call(f.request(client, length, Body::empty())).await,
            StatusCode::NOT_FOUND,
            "attachment_not_found",
        )
        .await;
    }
}

#[fukulow_test::test]
async fn upload_replay_waits_for_concurrent_expiry(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let client = Uuid::new_v4();
    let first = f.call(f.request(client, 1, Body::from("x"))).await;
    assert_eq!(first.status(), StatusCode::CREATED);
    let id: Uuid = body(first).await["id"].as_str().unwrap().parse().unwrap();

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
    assert_eq!(f.assert_abandoned(client, "expired").await, id);
    assert_eq!(f.balance().await, (0, 0, 0));
}

#[fukulow_test::test]
async fn upload_removal_releases_quota_once_and_abandoned_rows_are_never_due(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let client = Uuid::new_v4();
    let upload = f.call(f.request(client, 1, Body::from("x"))).await;
    let id = body(upload).await["id"].as_str().unwrap().parse().unwrap();
    let other = f.call(f.request(Uuid::new_v4(), 2, Body::from("yz"))).await;
    let other_id = body(other).await["id"].as_str().unwrap().parse().unwrap();
    let pool = &f.pools.app;
    let key = f.key(id);
    f.expire(id, 1).await;
    f.expire(other_id, 2).await;

    assert!(
        expiry_rows::permit_removal(pool, key, Removal::Expired)
            .await
            .unwrap()
    );
    assert!(f.object(id).exists());
    assert_eq!(f.balance().await, (0, 3, 3));
    f.uploads.store.delete(key).await.unwrap();
    let (first, second) = tokio::join!(
        expiry_rows::record_removal(pool, key),
        expiry_rows::record_removal(pool, key),
    );
    first.unwrap();
    second.unwrap();
    sweep::remove(&f.uploads, pool, key, Removal::Expired)
        .await
        .unwrap();
    assert_eq!(f.assert_abandoned(client, "expired").await, id);
    assert_eq!(f.balance().await, (0, 2, 2));
    let (cursor, cutoff) = (i64::MIN, i64::MAX);
    assert_eq!(
        expiry_rows::due(pool, f.org, cursor, Uuid::nil(), Some(cutoff), 16)
            .await
            .unwrap(),
        vec![(2, other_id, cutoff)]
    );
}

#[fukulow_test::test]
async fn upload_cleanup_retries_return_the_recorded_failure(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    for (reason, status, error) in [
        (
            Removal::Timeout,
            StatusCode::REQUEST_TIMEOUT,
            "upload_timeout",
        ),
        (
            Removal::StorageError,
            StatusCode::SERVICE_UNAVAILABLE,
            "attachment_storage_unavailable",
        ),
    ] {
        let client = Uuid::new_v4();
        let id: Uuid = sqlx::query_scalar(
            "INSERT INTO attachments (organization_id, id, channel_id, uploader, client_upload_id,
                                      content_length, file_name, state, expires_at_ms)
             VALUES ($1, gen_random_uuid(), $2, $3, $4, 0, '添付.txt', 'uploading', $5)
             RETURNING id",
        )
        .bind(f.org)
        .bind(f.channel)
        .bind(f.owner)
        .bind(client)
        .bind(i64::MAX)
        .fetch_one(&f.pools.admin)
        .await
        .unwrap();
        let pool = &f.pools.app;
        assert!(
            expiry_rows::permit_removal(pool, f.key(id), reason)
                .await
                .unwrap()
        );
        let check_retry = async || {
            let replay = f.call(f.request(client, 0, Body::empty())).await;
            if status == StatusCode::SERVICE_UNAVAILABLE {
                assert_eq!(replay.headers()[header::RETRY_AFTER], "1");
            }
            denial(replay, status, error).await;
            denial(
                f.call(f.request(client, 1, Body::empty())).await,
                StatusCode::CONFLICT,
                "upload_intent_conflict",
            )
            .await;
        };
        check_retry().await;
        sweep::remove(&f.uploads, pool, f.key(id), reason)
            .await
            .unwrap();
        assert_eq!(f.assert_abandoned(client, reason.code()).await, id);
        check_retry().await;
    }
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
    for &(client, id) in &expired[1..16] {
        assert_eq!(f.assert_abandoned(client, "expired").await, id);
    }
    denial(
        f.call(f.request(expired[0].0, 2, Body::empty())).await,
        StatusCode::NOT_FOUND,
        "attachment_not_found",
    )
    .await;
    assert_eq!(f.balance().await, (0, 3, 3));
    sweep::sweep(&f.uploads, &f.pools.app, &mut cursor)
        .await
        .unwrap();
    for &(client, id) in &expired[16..] {
        assert_eq!(f.assert_abandoned(client, "expired").await, id);
    }
    assert_eq!(f.balance().await, (0, 1, 1));
    std::fs::remove_dir(failed).unwrap();
    sweep::sweep(&f.uploads, &f.pools.app, &mut cursor)
        .await
        .unwrap();
    sweep::sweep(&f.uploads, &f.pools.app, &mut cursor)
        .await
        .unwrap();
    assert_eq!(f.attachment_count().await, 18);
    assert_eq!(f.balance().await, (0, 0, 0));
    for (client, id) in &expired {
        assert_eq!(f.assert_abandoned(*client, "expired").await, *id);
    }
    denial(
        f.call(f.request(expired[0].0, 1, Body::from("x"))).await,
        StatusCode::NOT_FOUND,
        "attachment_not_found",
    )
    .await;
}
