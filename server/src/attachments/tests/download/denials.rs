use super::*;
use crate::{
    auth::{scoped_session::test_fixtures, set_member_active_for_test},
    messages::attachment_message::delete_for_test,
};

#[tokio::test]
async fn disabled_download_routes_are_absent() {
    let pool = PgPool::connect_lazy("postgres://unused:unused@127.0.0.1:1/unused").unwrap();
    let app = crate::app(AppState::with_test_pool(pool), Default::default());
    for method in [Method::GET, Method::HEAD] {
        let response = app
            .clone()
            .oneshot(download_request(method, Uuid::nil(), Uuid::nil(), "", &[]))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert!(!response.headers().contains_key(header::CONTENT_TYPE));
        assert!(
            to_bytes(response.into_body(), 1024)
                .await
                .unwrap()
                .is_empty()
        );
    }
}

#[fukulow_test::test]
async fn download_hides_foreign_organization_and_unknown_id(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let (id, _) = f.bound(f.channel, vec![6], 1).await;
    let foreign = organization(&f.pools.admin).await;
    let token = member(&f.pools.admin, foreign, f.owner, "owner").await;
    for (org, id, token) in [
        (f.org, id, token.as_str()),
        (foreign, id, token.as_str()),
        (foreign, id, f.token.as_str()),
        (f.org, Uuid::new_v4(), f.token.as_str()),
    ] {
        assert_hidden(
            f.call(download_request(Method::GET, org, id, token, &[]))
                .await,
            false,
        )
        .await;
    }
}

#[fukulow_test::test]
async fn download_requires_private_channel_grant_even_for_owner_and_admin(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let private = f.private_channel().await;
    let (id, _) = f.bound(private, vec![6], 1).await;
    for role in ["owner", "admin", "member"] {
        let stranger = member(&f.pools.admin, f.org, Uuid::new_v4(), role).await;
        assert_hidden(f.get(id, &stranger, &[]).await, false).await;
    }
    assert_eq!(f.get(id, &f.token, &[]).await.status(), StatusCode::OK);
}

#[fukulow_test::test]
async fn download_requires_dm_participation_and_survives_peer_deactivation(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let peer = Uuid::new_v4();
    let peer_token = member(&f.pools.admin, f.org, peer, "member").await;
    let dm = f.dm(peer).await;
    let (id, _) = f.bound(dm, vec![6], 1).await;
    for role in ["owner", "admin", "member"] {
        let stranger = member(&f.pools.admin, f.org, Uuid::new_v4(), role).await;
        assert_hidden(f.get(id, &stranger, &[]).await, false).await;
    }
    assert_eq!(f.get(id, &peer_token, &[]).await.status(), StatusCode::OK);
    set_member_active_for_test(&f.pools.admin, f.org, peer, false).await;
    assert_hidden(f.get(id, &peer_token, &[]).await, false).await;
    assert_eq!(f.get(id, &f.token, &[]).await.status(), StatusCode::OK);
    set_member_active_for_test(&f.pools.admin, f.org, peer, true).await;
    for method in [Method::GET, Method::HEAD] {
        let head = method == Method::HEAD;
        let request = download_request(
            method,
            f.org,
            id,
            &peer_token,
            &[(header::IF_NONE_MATCH, "*")],
        );
        assert_hidden(f.call(request).await, head).await;
    }
    let renewed = bearer_json_request(
        &f.app,
        "POST",
        &format!("/api/v1/orgs/{}/dms", f.org),
        &f.token,
        json!({"member_id":peer, "renew":true}),
    )
    .await;
    assert_eq!(renewed.status(), StatusCode::OK);
    assert_eq!(body(renewed).await["id"], dm.to_string());
    assert_eq!(f.get(id, &peer_token, &[]).await.status(), StatusCode::OK);
}

#[fukulow_test::test]
async fn download_rechecks_guest_grant_and_keeps_archived_channels_readable(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let (id, _) = f.bound(f.channel, vec![6], 1).await;
    let guest = Uuid::new_v4();
    let token = member(&f.pools.admin, f.org, guest, "guest").await;
    assert_hidden(f.get(id, &token, &[]).await, false).await;
    let path = format!("/api/v1/orgs/{}/channels/{}", f.org, f.channel);
    let added = bearer_json_request(
        &f.app,
        "POST",
        &format!("{path}/members"),
        &f.token,
        json!({"member_id":guest}),
    )
    .await;
    assert_eq!(added.status(), StatusCode::NO_CONTENT);
    let archived =
        bearer_json_request(&f.app, "PATCH", &path, &f.token, json!({"archived":true})).await;
    assert_eq!(archived.status(), StatusCode::NO_CONTENT);
    let granted = f.get(id, &token, &[]).await;
    assert_eq!(granted.status(), StatusCode::OK);
    let etag = granted.headers()[header::ETAG].to_str().unwrap().to_owned();
    drop(granted);
    let removed = bearer_json_request(
        &f.app,
        "DELETE",
        &format!("{path}/members/{guest}"),
        &f.token,
        json!(null),
    )
    .await;
    assert_eq!(removed.status(), StatusCode::NO_CONTENT);
    assert_hidden(
        f.get(id, &token, &[(header::IF_NONE_MATCH, &etag)]).await,
        false,
    )
    .await;
}

#[fukulow_test::test]
async fn download_rechecks_deactivated_member(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let (id, _) = f.bound(f.channel, vec![6], 1).await;
    let viewer = Uuid::new_v4();
    let token = member(&f.pools.admin, f.org, viewer, "member").await;
    assert_eq!(f.get(id, &token, &[]).await.status(), StatusCode::OK);
    set_member_active_for_test(&f.pools.admin, f.org, viewer, false).await;
    assert_hidden(f.get(id, &token, &[]).await, false).await;
}

#[fukulow_test::test]
async fn download_hides_unbound_abandoned_and_deleted_attachments(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let (id, message) = f.bound(f.channel, vec![6], 1).await;
    let reader = member(&f.pools.admin, f.org, Uuid::new_v4(), "member").await;
    assert_eq!(f.get(id, &reader, &[]).await.status(), StatusCode::OK);
    delete_for_test(&f.pools.admin, f.org, message).await;
    assert!(f.object(id).exists());
    let unbound = f.upload_bytes(f.channel, vec![6]).await;
    let abandoned = f.upload_bytes(f.channel, vec![6]).await;
    f.expire(abandoned, 1).await;
    crate::attachments::sweep::sweep(&f.uploads, &f.pools.app, &mut Default::default())
        .await
        .unwrap();
    assert!(!f.object(abandoned).exists());
    for id in [id, unbound, abandoned] {
        assert_hidden(f.get(id, &f.token, &[]).await, false).await;
    }
    for method in [Method::GET, Method::HEAD] {
        let head = method == Method::HEAD;
        let request = download_request(
            method,
            f.org,
            unbound,
            &reader,
            &[(header::IF_NONE_MATCH, "*")],
        );
        assert_hidden(f.call(request).await, head).await;
    }
}

#[fukulow_test::test]
async fn download_rejects_missing_expired_and_replaced_sessions(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let (id, _) = f.bound(f.channel, vec![6], 1).await;
    let viewer = Uuid::new_v4();
    let original = member(&f.pools.admin, f.org, viewer, "member").await;
    assert_eq!(f.get(id, &original, &[]).await.status(), StatusCode::OK);
    test_fixtures::expire(&f.pools.admin, &original).await;
    let conditional = [(header::IF_NONE_MATCH, "*")];
    for token in ["", &original] {
        denial(
            f.get(id, token, &conditional).await,
            StatusCode::UNAUTHORIZED,
            "invalid credentials",
        )
        .await;
    }
    let current = test_fixtures::replace(&f.pools.admin, &original).await;
    assert_eq!(f.get(id, &current, &[]).await.status(), StatusCode::OK);
    let next = test_fixtures::replace(&f.pools.admin, &current).await;
    denial(
        f.get(id, &current, &conditional).await,
        StatusCode::UNAUTHORIZED,
        "invalid credentials",
    )
    .await;
    assert_eq!(f.get(id, &next, &[]).await.status(), StatusCode::OK);
}

#[fukulow_test::test]
async fn unauthorized_download_conditionals_never_expose_etag_or_length(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let channel = f.private_channel().await;
    let (id, _) = f.bound(channel, vec![6; 713], 1).await;
    let stranger = member(&f.pools.admin, f.org, Uuid::new_v4(), "member").await;
    let response = f.get(id, &f.token, &[]).await;
    let etag = response.headers()[header::ETAG]
        .to_str()
        .unwrap()
        .to_owned();
    drop(response);
    for headers in [
        vec![
            (header::IF_NONE_MATCH, etag.as_str()),
            (header::RANGE, "bytes=800-"),
        ],
        vec![(header::IF_NONE_MATCH, "*")],
        vec![
            (header::IF_RANGE, etag.as_str()),
            (header::RANGE, "bytes=800-"),
        ],
        vec![(header::RANGE, "bytes=0-3")],
    ] {
        for method in [Method::GET, Method::HEAD] {
            for id in [id, Uuid::new_v4()] {
                let head = method == Method::HEAD;
                assert_hidden(
                    f.call(download_request(
                        method.clone(),
                        f.org,
                        id,
                        &stranger,
                        &headers,
                    ))
                    .await,
                    head,
                )
                .await;
            }
        }
    }
}
