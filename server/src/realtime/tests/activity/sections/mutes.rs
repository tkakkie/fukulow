use super::*;
use axum::{body::Body, http::Request};
use tower::ServiceExt;

async fn change_mute(f: &Fixture, channel: Uuid, method: &str) -> Response {
    f.app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(format!(
                    "/api/v1/orgs/{}/me/channel-mutes/{channel}",
                    f.organization
                ))
                .header(header::AUTHORIZATION, format!("Bearer {}", f.token))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap()
}

#[fukulow_test::test]
async fn mute_notice_recipients(pool: PgPool) {
    let f = fixture(&pool).await;
    let delivery = &f.state.message_delivery.channel_access.activity;
    let auth = extract_auth(f.state.clone(), &f.token).await;
    let mut caller = connect(&f, &f.token).await;
    subscribe(&mut caller, f.channel, 0).await;
    assert_eq!(raw_event(&mut caller).await["type"], "subscribed");
    let second = session::another_session(&pool, f.organization, f.member).await;
    let mut idle = connect(&f, &second).await;

    let mut others = Vec::new();
    for other_role in ["member", "owner", "admin"] {
        let (id, token) = member(&pool, f.organization).await;
        role(&pool, &f, id, other_role).await;
        others.push(connect(&f, &token).await);
    }
    let foreign = organization(&pool).await;
    // The Organization is the only difference in the recipient identity.
    sqlx::query("INSERT INTO users (organization_id,id,account_id,name,role) SELECT $1,id,account_id,'Other','member' FROM users WHERE organization_id=$2 AND id=$3")
        .bind(foreign).bind(f.organization).bind(f.member).execute(&pool).await.unwrap();
    let mut foreign_request = format!("ws://{}/api/v1/orgs/{foreign}/ws", f.server.address)
        .into_client_request()
        .unwrap();
    foreign_request.headers_mut().insert(
        header::AUTHORIZATION,
        format!("Bearer {}", f.token).parse().unwrap(),
    );
    let mut foreign_socket = tokio_tungstenite::connect_async(foreign_request)
        .await
        .unwrap()
        .0;
    assert_eq!(
        raw_event(&mut foreign_socket).await,
        json!({"type":"activity_ready"})
    );
    others.push(foreign_socket);

    let mut old = auth.clone();
    old.membership_revision -= 1;
    let stale = delivery.register(&old);
    let ended_token = session::another_session(&pool, f.organization, f.member).await;
    let ended_auth = extract_auth(f.state.clone(), &ended_token).await;
    let ended = delivery.register(&ended_auth);
    sqlx::query("DELETE FROM account_sessions WHERE token_hash=$1")
        .bind(ended_auth.session_hash())
        .execute(&pool)
        .await
        .unwrap();

    for (method, generation, ids) in [("PUT", 1, vec![f.channel]), ("DELETE", 2, vec![])] {
        assert_eq!(
            change_mute(&f, f.channel, method).await.status(),
            StatusCode::NO_CONTENT
        );
        let committed = layout(&f).await;
        assert_eq!(committed["generation"], generation.to_string());
        assert_eq!(committed["muted_channel_ids"], json!(ids));
        expect_once(&f, &mut caller, generation).await;
        expect_once(&f, &mut idle, generation).await;
        for other in &mut others {
            assert!(notices(&f, other).await.is_empty());
        }
        tokio::join!(quiet(&stale), quiet(&ended));
    }
}

#[fukulow_test::test]
async fn mute_notice_silence(pool: PgPool) {
    let f = fixture(&pool).await;
    let mut owner = connect(&f, &f.token).await;
    let baseline = layout(&f).await;

    assert_eq!(
        change_mute(&f, f.channel, "DELETE").await.status(),
        StatusCode::NO_CONTENT
    );
    let generation_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM member_section_generations WHERE organization_id=$1 AND member_id=$2",
    )
    .bind(f.organization)
    .bind(f.member)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(generation_rows, 0);
    assert_eq!(
        change_mute(&f, Uuid::new_v4(), "PUT").await.status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(layout(&f).await, baseline);
    assert!(notices(&f, &mut owner).await.is_empty());

    sqlx::raw_sql(
        "CREATE FUNCTION reject_mute_commit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected rollback' USING ERRCODE='23514'; END $$;
        CREATE CONSTRAINT TRIGGER reject_mute_commit AFTER INSERT ON channel_mutes
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_mute_commit();",
    )
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(
        change_mute(&f, f.channel, "PUT").await.status(),
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert_eq!(layout(&f).await, baseline);
    assert!(notices(&f, &mut owner).await.is_empty());

    sqlx::query("DROP TRIGGER reject_mute_commit ON channel_mutes")
        .execute(&pool)
        .await
        .unwrap();
    for (method, generation) in [("PUT", 1), ("DELETE", 2)] {
        assert_eq!(
            change_mute(&f, f.channel, method).await.status(),
            StatusCode::NO_CONTENT
        );
        expect_once(&f, &mut owner, generation).await;
        let committed = layout(&f).await;
        assert_eq!(
            change_mute(&f, f.channel, method).await.status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(layout(&f).await, committed);
        assert!(notices(&f, &mut owner).await.is_empty());
    }
}
