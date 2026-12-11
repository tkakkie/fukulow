use super::*;
use crate::test_support::{Blocked, Count, wait_blocked};
use axum::body::Bytes;
use futures_util::stream;
use std::io;

#[fukulow_test::test]
async fn upload_reserves_before_streaming_and_replays_without_double_charge(pool: PgPool) {
    let size = 40 * 1024;
    let limits = UploadLimits {
        organization_bytes: size as i64,
        ..Default::default()
    };
    let f = Fixture::new(pool, limits).await;
    let client = Uuid::new_v4();
    let (resume, wait) = tokio::sync::oneshot::channel::<()>();
    let stream = stream::once(async move {
        wait.await.unwrap();
        Ok::<_, io::Error>(Bytes::from(vec![42; size]))
    });
    let first = tokio::spawn(f.app.clone().oneshot(f.request(
        client,
        size,
        Body::from_stream(stream),
    )));
    let id = f.wait_uploading(client).await;
    assert_eq!(f.balance().await, (size as i64, 0, size as i64));
    assert!(!f.object(id).exists());

    denial(
        f.call(f.request(Uuid::new_v4(), 1, Body::from("x"))).await,
        StatusCode::CONFLICT,
        "attachment_quota",
    )
    .await;
    let retry = f.call(f.request(client, size, Body::empty())).await;
    assert_eq!(retry.headers()[header::RETRY_AFTER], "1");
    denial(retry, StatusCode::CONFLICT, "upload_in_progress").await;
    let changed = f.call(f.request(client, size + 1, Body::empty())).await;
    denial(changed, StatusCode::CONFLICT, "upload_intent_conflict").await;

    resume.send(()).unwrap();
    let first = first.await.unwrap().unwrap();
    assert_eq!(first.status(), StatusCode::CREATED);
    let canonical = body(first).await;
    assert_eq!(canonical["id"], id.to_string());
    assert_eq!(canonical["file_name"], "添付.txt");
    assert_eq!(canonical["content_type"], "application/octet-stream");
    let retry = f.call(f.request(client, size, Body::empty())).await;
    assert_eq!(retry.status(), StatusCode::CREATED);
    assert_eq!(body(retry).await, canonical);

    let different_channel = channel(&f.pools.admin, f.org, "public", "different").await;
    let different_intents = [
        request(
            f.org,
            different_channel,
            client,
            Some(&f.token),
            Some(size),
            Body::empty(),
        ),
        {
            let mut renamed = f.request(client, size, Body::empty());
            renamed
                .headers_mut()
                .insert("x-attachment-filename", "other.txt".parse().unwrap());
            renamed
        },
    ];
    for changed in different_intents {
        denial(
            f.call(changed).await,
            StatusCode::CONFLICT,
            "upload_intent_conflict",
        )
        .await;
    }
    assert_eq!(f.balance().await, (0, size as i64, size as i64));
    assert_eq!(f.attachment_count().await, 1);
    assert_eq!(tokio::fs::read(f.object(id)).await.unwrap(), vec![42; size]);
    let hash: Vec<u8> =
        sqlx::query_scalar("SELECT sha256 FROM attachments WHERE organization_id=$1 AND id=$2")
            .bind(f.org)
            .bind(id)
            .fetch_one(&f.pools.admin)
            .await
            .unwrap();
    use sha2::Digest;
    assert_eq!(hash, sha2::Sha256::digest(vec![42; size]).as_slice());
}

#[fukulow_test::test]
async fn concurrent_upload_begins_with_same_key_reserve_once(pool: PgPool) {
    let f = Fixture::new(
        pool,
        UploadLimits {
            member_per_minute: 1,
            ..Default::default()
        },
    )
    .await;
    let client = Uuid::new_v4();
    let mut storage = f.pools.admin.begin().await.unwrap();
    sqlx::query("SELECT spent FROM attachment_usage WHERE counter = 'storage' FOR UPDATE")
        .execute(&mut *storage)
        .await
        .unwrap();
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
    // The first begin has inserted its pending row, which is still uncommitted.
    wait_blocked(
        &f.pools.admin,
        Blocked::LockQuery("%attachment_usage WHERE counter = $1 FOR NO KEY UPDATE%"),
        Count::Exactly(1),
        Duration::from_secs(5),
    )
    .await;
    let second = tokio::spawn(f.app.clone().oneshot(f.request(client, 3, Body::empty())));
    wait_blocked(
        &f.pools.admin,
        Blocked::LockQuery("INSERT INTO public.attachments%"),
        Count::Exactly(1),
        Duration::from_secs(5),
    )
    .await;
    storage.commit().await.unwrap();

    let second = second.await.unwrap().unwrap();
    assert_eq!(second.headers()[header::RETRY_AFTER], "1");
    denial(second, StatusCode::CONFLICT, "upload_in_progress").await;
    assert_eq!(f.attachment_count().await, 1);
    assert_eq!(f.balance().await, (3, 0, 3));

    resume.send(()).unwrap();
    let first = first.await.unwrap().unwrap();
    assert_eq!(first.status(), StatusCode::CREATED);
    let canonical = body(first).await;
    let retry = f.call(f.request(client, 3, Body::empty())).await;
    assert_eq!(retry.status(), StatusCode::CREATED);
    assert_eq!(body(retry).await, canonical);
    assert_eq!(f.balance().await, (0, 3, 3));
}

#[fukulow_test::test]
async fn upload_abort_and_incomplete_bodies_clean_up_quota_and_key(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let client = Uuid::new_v4();
    let (first_frame, received) = tokio::sync::oneshot::channel();
    let stream = stream::once(async move {
        first_frame.send(()).unwrap();
        Ok::<_, io::Error>(Bytes::from_static(b"partial"))
    })
    .chain(stream::pending());
    let waiting = tokio::spawn(f.app.clone().oneshot(f.request(
        client,
        20,
        Body::from_stream(stream),
    )));
    let id = f.wait_uploading(client).await;
    received.await.unwrap();
    waiting.abort();
    assert!(waiting.await.unwrap_err().is_cancelled());
    tokio::time::timeout(Duration::from_secs(5), f.uploads.work.drained())
        .await
        .unwrap();
    assert_eq!(f.balance().await, (0, 0, 0));
    assert_eq!(f.assert_abandoned(client, "invalid_body").await, id);
    let response = f
        .call(f.request(client, 20, Body::from("another attempt")))
        .await;
    denial(response, StatusCode::BAD_REQUEST, "invalid_upload_body").await;
    let response = f.call(f.request(client, 21, Body::empty())).await;
    denial(response, StatusCode::CONFLICT, "upload_intent_conflict").await;
    let mut renamed = f.request(client, 20, Body::empty());
    renamed
        .headers_mut()
        .insert("x-attachment-filename", "other.txt".parse().unwrap());
    denial(
        f.call(renamed).await,
        StatusCode::CONFLICT,
        "upload_intent_conflict",
    )
    .await;

    for (length, body) in [
        (2, Body::from("x")),
        (1, Body::from("xx")),
        (
            2,
            Body::from_stream(stream::iter([
                Ok(Bytes::from_static(b"x")),
                Err(io::Error::other("closed")),
            ])),
        ),
    ] {
        let client = Uuid::new_v4();
        let response = f.call(f.request(client, length, body)).await;
        denial(response, StatusCode::BAD_REQUEST, "invalid_upload_body").await;
        f.assert_abandoned(client, "invalid_body").await;
    }
    assert_eq!(f.balance().await, (0, 0, 0));
    assert_eq!(f.attachment_count().await, 4);
    assert!(
        std::fs::read_dir(f.directory.0.join(".staging"))
            .unwrap()
            .next()
            .is_none()
    );
}

#[fukulow_test::test]
async fn upload_enforces_body_limit_and_both_storage_quotas(pool: PgPool) {
    let limits = UploadLimits {
        file_bytes: 3,
        organization_bytes: 4,
        storage_bytes: 4,
        ..Default::default()
    };
    let f = Fixture::new(pool, limits).await;
    let missing = request(
        f.org,
        f.channel,
        Uuid::new_v4(),
        Some(&f.token),
        None,
        Body::from("x"),
    );
    denial(
        f.call(missing).await,
        StatusCode::LENGTH_REQUIRED,
        "content_length_required",
    )
    .await;
    let unread = || {
        Body::from_stream(stream::poll_fn(
            |_| -> std::task::Poll<Option<Result<Bytes, io::Error>>> {
                panic!("a refused body was polled");
            },
        ))
    };
    denial(
        f.call(f.request(Uuid::new_v4(), 4, unread())).await,
        StatusCode::PAYLOAD_TOO_LARGE,
        "attachment_too_large",
    )
    .await;
    let accepted = f
        .call(f.request(Uuid::new_v4(), 3, Body::from("abc")))
        .await;
    assert_eq!(accepted.status(), StatusCode::CREATED);
    denial(
        f.call(f.request(Uuid::new_v4(), 2, unread())).await,
        StatusCode::CONFLICT,
        "attachment_quota",
    )
    .await;

    let org = organization(&f.pools.admin).await;
    let token = member(&f.pools.admin, org, f.owner, "owner").await;
    let other_channel = channel(&f.pools.admin, org, "public", "other").await;
    let refused = request(
        org,
        other_channel,
        Uuid::new_v4(),
        Some(&token),
        Some(2),
        unread(),
    );
    denial(
        f.call(refused).await,
        StatusCode::SERVICE_UNAVAILABLE,
        "attachment_storage_unavailable",
    )
    .await;
    assert_eq!(f.balance().await, (0, 3, 3));
    let other_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM attachments WHERE organization_id=$1")
            .bind(org)
            .fetch_one(&f.pools.admin)
            .await
            .unwrap();
    assert_eq!(other_count, 0);
}

#[fukulow_test::test]
async fn uploads_refuse_storage_resync_and_full_storage_even_when_empty(pool: PgPool) {
    let f = Fixture::new(
        pool,
        UploadLimits {
            storage_bytes: 4,
            ..Default::default()
        },
    )
    .await;
    let empty = Uuid::new_v4();
    let nonempty = Uuid::new_v4();
    for (resync_required, spent) in [(true, 0), (false, 4), (false, 5)] {
        sqlx::query(
            "UPDATE attachment_usage SET resync_required=$1, spent=$2 WHERE counter='storage'",
        )
        .bind(resync_required)
        .bind(spent)
        .execute(&f.pools.admin)
        .await
        .unwrap();
        for (client, length) in [(empty, 0), (nonempty, 1)] {
            let unread = Body::from_stream(stream::poll_fn(
                |_| -> std::task::Poll<Option<Result<Bytes, io::Error>>> {
                    panic!("a refused body was polled");
                },
            ));
            denial(
                f.call(f.request(client, length, unread)).await,
                StatusCode::SERVICE_UNAVAILABLE,
                "attachment_storage_unavailable",
            )
            .await;
        }
        assert_eq!(f.attachment_count().await, 0);
        assert_eq!(f.balance().await, (0, 0, spent));
        let object_prefix = format!("{}-", f.org);
        let has_object = std::fs::read_dir(&f.directory.0).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(&object_prefix)
        });
        assert!(!has_object);
    }

    sqlx::query("UPDATE attachment_usage SET spent=3 WHERE counter='storage'")
        .execute(&f.pools.admin)
        .await
        .unwrap();
    let accepted = f.call(f.request(empty, 0, Body::empty())).await;
    assert_eq!(accepted.status(), StatusCode::CREATED);
    let id = body(accepted).await["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(tokio::fs::read(f.object(id)).await.unwrap(), b"");
    assert_eq!(f.balance().await, (0, 0, 3));
    assert_eq!(
        f.call(f.request(nonempty, 1, Body::from("x")))
            .await
            .status(),
        StatusCode::CREATED
    );
    assert_eq!(f.balance().await, (0, 1, 4));
}

#[fukulow_test::test]
async fn refused_uploads_do_not_spend_another_organizations_admission_budget(pool: PgPool) {
    let limits = UploadLimits {
        file_bytes: 2,
        organization_bytes: 1,
        member_per_minute: 1,
        process_per_minute: 2,
        ..Default::default()
    };
    let f = Fixture::new(pool, limits).await;
    let private = channel(&f.pools.admin, f.org, "private", "private").await;
    let forbidden = request(
        f.org,
        private,
        Uuid::new_v4(),
        Some(&f.token),
        Some(1),
        Body::from("x"),
    );
    denial(
        f.call(forbidden).await,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    denial(
        f.call(f.request(Uuid::new_v4(), 3, Body::empty())).await,
        StatusCode::PAYLOAD_TOO_LARGE,
        "attachment_too_large",
    )
    .await;

    let client = Uuid::new_v4();
    let first = f.call(f.request(client, 1, Body::from("x"))).await;
    assert_eq!(first.status(), StatusCode::CREATED);
    let canonical = body(first).await;
    denial(
        f.call(f.request(client, 2, Body::empty())).await,
        StatusCode::CONFLICT,
        "upload_intent_conflict",
    )
    .await;
    denial(
        f.call(f.request(Uuid::new_v4(), 1, Body::from("x"))).await,
        StatusCode::CONFLICT,
        "attachment_quota",
    )
    .await;

    let org = organization(&f.pools.admin).await;
    let channel = channel(&f.pools.admin, org, "public", "other").await;
    let token = member(&f.pools.admin, org, Uuid::new_v4(), "owner").await;
    let accepted = request(
        org,
        channel,
        Uuid::new_v4(),
        Some(&token),
        Some(1),
        Body::from("x"),
    );
    assert_eq!(f.call(accepted).await.status(), StatusCode::CREATED);
    let replay = f.call(f.request(client, 1, Body::empty())).await;
    assert_eq!(replay.status(), StatusCode::CREATED);
    assert_eq!(body(replay).await, canonical);
    assert_eq!(f.attachment_count().await, 1);
    assert_eq!(f.balance().await, (0, 1, 2));
}

#[fukulow_test::test]
async fn uploads_store_and_replay_a_normalized_file_name(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let client = Uuid::new_v4();
    let mut upload = f.request(client, 1, Body::from("x"));
    let encoded = "%2F%5C%E6%B7%BB%E4%BB%98%E2%80%AE.txt%E2%81%A6%E2%81%A9%E2%80%8E%E2%80%8F%D8%9C";
    upload
        .headers_mut()
        .insert("x-attachment-filename", encoded.parse().unwrap());
    let first = f.call(upload).await;
    assert_eq!(first.status(), StatusCode::CREATED);
    let canonical = body(first).await;
    assert_eq!(canonical["file_name"], "__添付_.txt_____");
    let stored: String = sqlx::query_scalar(
        "SELECT file_name FROM attachments WHERE organization_id=$1 AND client_upload_id=$2",
    )
    .bind(f.org)
    .bind(client)
    .fetch_one(&f.pools.admin)
    .await
    .unwrap();
    assert_eq!(canonical["file_name"], stored);

    let mut retry = f.request(client, 1, Body::empty());
    retry.headers_mut().insert(
        "x-attachment-filename",
        "__%E6%B7%BB%E4%BB%98_.txt_____".parse().unwrap(),
    );
    let retry = f.call(retry).await;
    assert_eq!(retry.status(), StatusCode::CREATED);
    assert_eq!(body(retry).await, canonical);
}

#[fukulow_test::test]
async fn upload_enforces_member_and_process_concurrency_and_rates(pool: PgPool) {
    let limits = UploadLimits {
        member_concurrent: 1,
        process_concurrent: 2,
        member_per_minute: 2,
        process_per_minute: 4,
        ..Default::default()
    };
    let f = Fixture::new(pool, limits).await;
    let client = Uuid::new_v4();
    let other = member(&f.pools.admin, f.org, Uuid::new_v4(), "member").await;
    let third = member(&f.pools.admin, f.org, Uuid::new_v4(), "member").await;
    let pending = || Body::from_stream(stream::pending::<Result<Bytes, io::Error>>());
    let active = tokio::spawn(f.app.clone().oneshot(f.request(client, 1, pending())));
    let first_id = f.wait_uploading(client).await;

    let denied = f.call(f.request(Uuid::new_v4(), 1, Body::from("x"))).await;
    assert_eq!(denied.headers()[header::RETRY_AFTER], "1");
    denial(denied, StatusCode::TOO_MANY_REQUESTS, "upload_limit").await;
    let other_client = Uuid::new_v4();
    let other_active = tokio::spawn(f.app.clone().oneshot(request(
        f.org,
        f.channel,
        other_client,
        Some(&other),
        Some(1),
        pending(),
    )));
    let other_id = f.wait_uploading(other_client).await;
    let as_member = |token| {
        request(
            f.org,
            f.channel,
            Uuid::new_v4(),
            Some(token),
            Some(1),
            Body::from("x"),
        )
    };
    denial(
        f.call(as_member(&third)).await,
        StatusCode::TOO_MANY_REQUESTS,
        "upload_limit",
    )
    .await;
    for task in [active, other_active] {
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
    }
    f.uploads.work.drained().await;
    assert_eq!(f.assert_abandoned(client, "invalid_body").await, first_id);
    assert_eq!(
        f.assert_abandoned(other_client, "invalid_body").await,
        other_id
    );
    assert_eq!(
        f.call(as_member(&f.token)).await.status(),
        StatusCode::CREATED
    );
    denial(
        f.call(as_member(&f.token)).await,
        StatusCode::TOO_MANY_REQUESTS,
        "upload_limit",
    )
    .await;
    assert_eq!(
        f.call(as_member(&other)).await.status(),
        StatusCode::CREATED
    );
    denial(
        f.call(as_member(&third)).await,
        StatusCode::TOO_MANY_REQUESTS,
        "upload_limit",
    )
    .await;
    assert_eq!(f.attachment_count().await, 4);
    assert_eq!(f.balance().await, (0, 2, 2));
}

#[fukulow_test::test]
async fn upload_disconnects_over_http_after_receiving_partial_body(pool: PgPool) {
    use tokio::{
        io::AsyncWriteExt,
        net::{TcpListener, TcpStream},
    };
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut connection = TcpStream::connect(listener.local_addr().unwrap())
        .await
        .unwrap();
    let server = tokio::spawn(axum::serve(listener, f.app.clone()).into_future());
    let client = Uuid::new_v4();
    let request = format!(
        "PUT /api/v1/orgs/{}/channels/{}/attachments/{client} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nX-Attachment-Filename: file.txt\r\nContent-Length: 20\r\n\r\npartial",
        f.org, f.channel, f.token
    );
    connection.write_all(request.as_bytes()).await.unwrap();
    let id = f.wait_uploading(client).await;
    assert_eq!(f.balance().await, (20, 0, 20));
    drop(connection);
    tokio::time::timeout(Duration::from_secs(5), f.uploads.work.drained())
        .await
        .unwrap();
    assert_eq!(f.balance().await, (0, 0, 0));
    assert_eq!(f.assert_abandoned(client, "invalid_body").await, id);
    server.abort();
}

#[fukulow_test::test]
async fn upload_detects_split_headers_and_enforces_unbound_count(pool: PgPool) {
    let limits = UploadLimits {
        member_per_minute: 30,
        ..Default::default()
    };
    let f = Fixture::new(pool, limits).await;
    let failed = Uuid::new_v4();
    denial(
        f.call(f.request(failed, 1, Body::empty())).await,
        StatusCode::BAD_REQUEST,
        "invalid_upload_body",
    )
    .await;
    f.assert_abandoned(failed, "invalid_body").await;

    let gif: &'static [u8] = b"GIF89a\x01\0\x02\0\0\0\0\x2c\0\0\0\0\x01\0\x02\0\0\x02";
    for (data, expected_type) in [(gif, "image/gif"), (&gif[..13], "application/octet-stream")] {
        let chunks = stream::iter(
            data.chunks(3)
                .map(|chunk| Ok::<_, io::Error>(Bytes::from_static(chunk))),
        );
        let response = f
            .call(f.request(Uuid::new_v4(), data.len(), Body::from_stream(chunks)))
            .await;
        assert_eq!(response.status(), StatusCode::CREATED);
        let result = body(response).await;
        assert_eq!(result["content_type"], expected_type);
        if expected_type == "image/gif" {
            assert_eq!(result["width"], 1);
            assert_eq!(result["height"], 2);
        } else {
            assert!(result["width"].is_null());
        }
    }
    for _ in 2..20 {
        let response = f.call(f.request(Uuid::new_v4(), 0, Body::empty())).await;
        assert_eq!(response.status(), StatusCode::CREATED);
    }
    denial(
        f.call(f.request(Uuid::new_v4(), 0, Body::empty())).await,
        StatusCode::CONFLICT,
        "attachment_unbound_limit",
    )
    .await;
    assert_eq!(f.attachment_count().await, 21);
}

use futures_util::StreamExt;
