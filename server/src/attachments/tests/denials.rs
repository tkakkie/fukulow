use super::*;
use crate::test_support::http::bearer_json_request;

#[tokio::test]
async fn attachments_disabled_route_does_not_exist() {
    let pool = PgPool::connect_lazy("postgres://unused:unused@127.0.0.1:1/unused").unwrap();
    let app = crate::app(AppState::with_test_pool(pool), Default::default());
    let response = app
        .oneshot(request(
            Uuid::nil(),
            Uuid::nil(),
            Uuid::nil(),
            None,
            None,
            Body::empty(),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
}

#[fukulow_test::test]
async fn upload_denies_missing_sessions_foreign_orgs_and_deactivated_members(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let foreign = organization(&f.pools.admin).await;
    let foreign_channel = channel(&f.pools.admin, foreign, "public", "foreign").await;
    let requests = [
        (
            f.org,
            f.channel,
            None,
            StatusCode::UNAUTHORIZED,
            "invalid credentials",
        ),
        (
            foreign,
            foreign_channel,
            Some(f.token.as_str()),
            StatusCode::NOT_FOUND,
            "organization_unavailable",
        ),
        (
            f.org,
            foreign_channel,
            Some(f.token.as_str()),
            StatusCode::NOT_FOUND,
            "channel not found",
        ),
    ];
    for (org, channel, token, status, error) in requests {
        let response = f
            .call(request(
                org,
                channel,
                Uuid::new_v4(),
                token,
                Some(1),
                Body::from("x"),
            ))
            .await;
        denial(response, status, error).await;
    }
    member(&f.pools.admin, f.org, Uuid::new_v4(), "owner").await;
    deactivate(&f, f.owner).await;
    let response = f.call(f.request(Uuid::new_v4(), 1, Body::from("x"))).await;
    denial(response, StatusCode::NOT_FOUND, "organization_unavailable").await;
    assert_eq!(f.attachment_count().await, 0);
    assert_eq!(f.balance().await, (0, 0, 0));
}

#[fukulow_test::test]
async fn upload_requires_private_grant_and_refuses_archived_channels(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let private = channel(&f.pools.admin, f.org, "private", "private").await;
    let guest = member(&f.pools.admin, f.org, Uuid::new_v4(), "guest").await;
    for (target, token) in [(private, &f.token), (f.channel, &guest)] {
        let response = f
            .call(request(
                f.org,
                target,
                Uuid::new_v4(),
                Some(token),
                Some(1),
                Body::from("x"),
            ))
            .await;
        denial(response, StatusCode::NOT_FOUND, "channel not found").await;
    }
    let key = Uuid::new_v4();
    assert_eq!(
        f.call(f.request(key, 1, Body::from("x"))).await.status(),
        StatusCode::CREATED
    );
    let abandoned = Uuid::new_v4();
    denial(
        f.call(f.request(abandoned, 1, Body::empty())).await,
        StatusCode::BAD_REQUEST,
        "invalid_upload_body",
    )
    .await;
    f.assert_abandoned(abandoned, "invalid_body").await;
    sqlx::query(
        "UPDATE channels SET archived_at=clock_timestamp() WHERE organization_id=$1 AND id=$2",
    )
    .bind(f.org)
    .bind(f.channel)
    .execute(&f.pools.admin)
    .await
    .unwrap();
    for upload in [key, abandoned, Uuid::new_v4()] {
        let response = f.call(f.request(upload, 1, Body::from("x"))).await;
        denial(response, StatusCode::CONFLICT, "channel_archived").await;
    }
    assert_eq!(f.attachment_count().await, 2);
    assert_eq!(f.balance().await, (0, 1, 1));
}

#[fukulow_test::test]
async fn upload_checks_dm_participation_and_current_peer_eligibility(pool: PgPool) {
    let f = Fixture::new(pool, UploadLimits::default()).await;
    let peer = Uuid::new_v4();
    member(&f.pools.admin, f.org, peer, "member").await;
    let stranger = member(&f.pools.admin, f.org, Uuid::new_v4(), "admin").await;
    let response = bearer_json_request(
        &f.app,
        "POST",
        &format!("/api/v1/orgs/{}/dms", f.org),
        &f.token,
        serde_json::json!({"member_id": peer}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let dm = body(response).await["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let send = |token| {
        request(
            f.org,
            dm,
            Uuid::new_v4(),
            Some(token),
            Some(1),
            Body::from("x"),
        )
    };
    denial(
        f.call(send(&stranger)).await,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    deactivate(&f, peer).await;
    denial(
        f.call(send(&f.token)).await,
        StatusCode::CONFLICT,
        "dm_peer_deactivated",
    )
    .await;
    sqlx::query("UPDATE users SET deactivated_at=NULL WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(peer)
        .execute(&f.pools.admin)
        .await
        .unwrap();
    denial(
        f.call(send(&f.token)).await,
        StatusCode::CONFLICT,
        "dm_peer_access_lapsed",
    )
    .await;
    assert_eq!(f.attachment_count().await, 0);
    assert_eq!(f.balance().await, (0, 0, 0));
}

async fn deactivate(f: &Fixture, member: Uuid) {
    sqlx::query(
        "UPDATE users SET deactivated_at=clock_timestamp() WHERE organization_id=$1 AND id=$2",
    )
    .bind(f.org)
    .bind(member)
    .execute(&f.pools.admin)
    .await
    .unwrap();
}
