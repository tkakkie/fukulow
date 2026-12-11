use super::*;
use crate::{
    attachments::{DownloadLimits, Removal, expiry_rows, sweep},
    messages::attachment_message::delete_for_test,
};
use axum::body::HttpBody;
use std::future::poll_fn;

async fn limited(pool: PgPool) -> Fixture {
    let mut f = Fixture::new(pool, UploadLimits::default()).await;
    f.uploads = f.uploads.with_download_limits(DownloadLimits {
        member_concurrent: 1,
        process_concurrent: 2,
        class_b_monthly: 8,
        ..Default::default()
    });
    let mut state = AppState::for_test(f.pools.app.clone()).await;
    state.attachment_uploads = Some(f.uploads.clone());
    f.app = crate::app(state, Default::default());
    f
}

#[fukulow_test::test]
async fn class_b_refuses_cap_and_unknown_usage_but_allows_304(pool: PgPool) {
    let f = limited(pool).await;
    let (id, _) = f.bound(f.channel, b"bytes".to_vec(), 1).await;
    let initial = f.get(id, &f.token, &[]).await;
    assert_eq!(initial.status(), StatusCode::OK);
    drop(initial);
    for (spent, unknown) in [(8, false), (0, true), (0, false)] {
        sqlx::query(
            "UPDATE public.attachment_usage
             SET usage_month = (extract(year FROM now() AT TIME ZONE 'UTC') * 12
                              + extract(month FROM now() AT TIME ZONE 'UTC'))::bigint,
                 spent=$1, resync_required=$2 WHERE counter='class_b'",
        )
        .bind(spent)
        .bind(unknown)
        .execute(&f.pools.admin)
        .await
        .unwrap();
        let conditional = f.get(id, &f.token, &[(header::IF_NONE_MATCH, "*")]).await;
        assert_eq!(conditional.status(), StatusCode::NOT_MODIFIED);
        let response = f.get(id, &f.token, &[]).await;
        if spent == 0 && !unknown {
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(to_bytes(response.into_body(), 16).await.unwrap(), "bytes");
        } else {
            assert_eq!(response.headers()[header::RETRY_AFTER], "1");
            assert!(!response.headers().contains_key(header::ETAG));
            denial(
                response,
                StatusCode::SERVICE_UNAVAILABLE,
                "attachment_storage_unavailable",
            )
            .await;
        }
        let stored_spent: i64 =
            sqlx::query_scalar("SELECT spent FROM public.attachment_usage WHERE counter='class_b'")
                .fetch_one(&f.pools.admin)
                .await
                .unwrap();
        assert_eq!(stored_spent, spent);
    }
}

#[fukulow_test::test]
async fn download_caps_release_after_disconnect_and_completed_body(pool: PgPool) {
    let f = limited(pool).await;
    let bytes = vec![6; 100_000];
    let (id, _) = f.bound(f.channel, bytes.clone(), 1).await;
    let other = member(&f.pools.admin, f.org, Uuid::new_v4(), "member").await;
    let third = member(&f.pools.admin, f.org, Uuid::new_v4(), "member").await;
    let owner = f.get(id, &f.token, &[]).await;
    assert_eq!(owner.status(), StatusCode::OK);
    let response = f.get(id, &f.token, &[]).await;
    assert_eq!(response.headers()[header::RETRY_AFTER], "1");
    denial(response, StatusCode::TOO_MANY_REQUESTS, "download_capacity").await;
    let second = f.get(id, &other, &[]).await;
    assert_eq!(second.status(), StatusCode::OK);
    denial(
        f.get(id, &third, &[]).await,
        StatusCode::TOO_MANY_REQUESTS,
        "download_capacity",
    )
    .await;

    let mut owner = owner.into_body();
    let first = poll_fn(|cx| std::pin::Pin::new(&mut owner).poll_frame(cx))
        .await
        .unwrap()
        .unwrap();
    assert!(first.into_data().unwrap().len() < bytes.len());
    drop(owner);
    let complete = f.get(id, &f.token, &[]).await;
    assert_eq!(complete.status(), StatusCode::OK);
    assert_eq!(
        to_bytes(complete.into_body(), bytes.len())
            .await
            .unwrap()
            .as_ref(),
        &bytes
    );
    assert_eq!(f.get(id, &third, &[]).await.status(), StatusCode::OK);
    drop(second);
}

#[fukulow_test::test]
async fn missing_or_mismatched_blob_releases_the_download_slot(pool: PgPool) {
    let f = limited(pool).await;
    let (broken, _) = f.bound(f.channel, vec![1, 2, 3], 1).await;
    let (valid, _) = f.bound(f.channel, vec![4], 2).await;
    std::fs::remove_file(f.object(broken)).unwrap();
    for wrong_size in [false, true] {
        if wrong_size {
            std::fs::write(f.object(broken), [1]).unwrap();
        }
        let response = f.get(broken, &f.token, &[]).await;
        assert!(!response.headers().contains_key(header::ETAG));
        denial(
            response,
            StatusCode::SERVICE_UNAVAILABLE,
            "attachment_storage_unavailable",
        )
        .await;
        let response = f.get(valid, &f.token, &[]).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            to_bytes(response.into_body(), 16).await.unwrap().as_ref(),
            &[4]
        );
    }
}

#[fukulow_test::test]
async fn expiry_cannot_remove_bound_blob_and_started_stream_survives_delete(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let bytes = vec![6; 100_000];
    let (id, message) = f.bound(f.channel, bytes.clone(), 1).await;
    let open = f.get(id, &f.token, &[]).await;
    assert_eq!(open.status(), StatusCode::OK);
    assert!(
        !expiry_rows::permit_removal(&f.pools.app, f.key(id), Removal::Expired)
            .await
            .unwrap()
    );

    let expired = f.upload_bytes(f.channel, vec![6]).await;
    f.expire(expired, 1).await;
    assert!(
        expiry_rows::permit_removal(&f.pools.app, f.key(expired), Removal::Expired)
            .await
            .unwrap()
    );
    assert!(
        !bind_for_test(&f.pools.app, f.key(expired), message)
            .await
            .unwrap()
    );

    delete_for_test(&f.pools.admin, f.org, message).await;
    sweep::sweep(&f.uploads, &f.pools.app, &mut Default::default())
        .await
        .unwrap();
    assert_hidden(f.get(id, &f.token, &[]).await, false).await;
    assert_hidden(f.get(expired, &f.token, &[]).await, false).await;
    assert!(f.object(id).exists());
    assert!(!f.object(expired).exists());
    assert_eq!(
        to_bytes(open.into_body(), bytes.len())
            .await
            .unwrap()
            .as_ref(),
        &bytes
    );
}

#[fukulow_test::test]
async fn attachment_binding_requires_message_in_same_organization_and_channel(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let id = f.upload_bytes(f.channel, vec![6]).await;
    let other_channel = f.private_channel().await;
    let same_org = insert_for_test(&f.pools.admin, f.org, other_channel, f.owner, 1).await;
    let foreign_org = organization(&f.pools.admin).await;
    member(&f.pools.admin, foreign_org, f.owner, "owner").await;
    let foreign_channel = channel(&f.pools.admin, foreign_org, "public", "Foreign").await;
    let foreign = insert_for_test(&f.pools.admin, foreign_org, foreign_channel, f.owner, 1).await;
    for message in [same_org, foreign] {
        let error = bind_for_test(&f.pools.app, f.key(id), message)
            .await
            .unwrap_err();
        assert_eq!(
            error.as_database_error().unwrap().constraint(),
            Some("attachment_bound_message")
        );
        assert_hidden(f.get(id, &f.token, &[]).await, false).await;
    }
    let message = insert_for_test(&f.pools.admin, f.org, f.channel, f.owner, 1).await;
    assert!(
        bind_for_test(&f.pools.app, f.key(id), message)
            .await
            .unwrap()
    );
    assert_eq!(f.get(id, &f.token, &[]).await.status(), StatusCode::OK);
}
