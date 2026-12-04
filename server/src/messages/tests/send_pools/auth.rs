use super::*;
use crate::test_support::{Blocked, Count, wait_blocked};

fn send_path(org: impl std::fmt::Display, channel: impl std::fmt::Display) -> String {
    format!("/api/v1/orgs/{org}/channels/{channel}/messages")
}

async fn attempt(app: &Router, path: &str, token: Option<&str>, value: Value) -> Response {
    let mut request = Request::post(path).header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    app.clone()
        .oneshot(request.body(Body::from(value.to_string())).unwrap())
        .await
        .unwrap()
}

async fn denied(response: Response, status: StatusCode, error: &str) {
    assert_eq!(response.status(), status);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert!(!response.headers().contains_key(header::RETRY_AFTER));
    assert_eq!(body(response).await, json!({"error": error}));
}

async fn expire_or_revoke(pool: &PgPool, token: &str, expire: bool) {
    let sql = if expire {
        "UPDATE account_sessions SET expires_at = now() - interval '1 second' WHERE token_hash = $1"
    } else {
        "DELETE FROM account_sessions WHERE token_hash = $1"
    };
    let changed = sqlx::query(sql)
        .bind(Sha256::digest(token.as_bytes()).to_vec())
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(changed.rows_affected(), 1);
}

pub(in crate::messages::tests) async fn assert_no_send(pool: &PgPool, state: &AppState, org: Uuid) {
    let counts: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM messages WHERE organization_id=$1),
                (SELECT count(*) FROM channel_message_sequences WHERE organization_id=$1),
                (SELECT count(*) FROM channel_log WHERE organization_id=$1)",
    )
    .bind(org)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(counts, (0, 0, 0));
    assert_eq!(state.message_delivery.admission().queued_sends(), 0);
    assert_eq!(state.message_delivery.send_limiter.pending(), 0);
    assert_eq!(state.message_delivery.send_limiter.buckets(), 0);
}

pub(in crate::messages::tests) async fn assert_preflight_unavailable(response: Response) {
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let delay: u64 = response.headers()[header::RETRY_AFTER]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!((1..=5).contains(&delay));
    assert_eq!(
        body(response).await,
        json!({"error": "send admission unavailable"})
    );
}

pub(in crate::messages::tests) async fn short_preflight(pool: &PgPool) -> AppState {
    let mut state = AppState::for_test(pool.clone()).await;
    state.message_delivery.send_limiter.enforce();
    state.send_preflight_pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_millis(250))
        .connect_with(state.send_preflight_pool.connect_options().as_ref().clone())
        .await
        .unwrap();
    state
}

#[fukulow_test::test]
async fn send_auth_preserves_denials_while_general_and_admitted_pools_are_full(pool: PgPool) {
    let (_, org, _, channel, token) = fixture(&pool).await;
    let foreign_org = organization(&pool).await;
    let outsider = member(&pool, foreign_org, Uuid::new_v4()).await;
    let inactive_id = Uuid::new_v4();
    let inactive = member(&pool, org, inactive_id).await;
    sqlx::query("UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(inactive_id)
        .execute(&pool)
        .await
        .unwrap();
    let expired = member(&pool, org, Uuid::new_v4()).await;
    let revoked = member(&pool, org, Uuid::new_v4()).await;
    expire_or_revoke(&pool, &expired, true).await;
    expire_or_revoke(&pool, &revoked, false).await;

    let state = AppState::for_test(pool.clone()).await;
    state.message_delivery.send_limiter.enforce();
    let pools = app_pools(state.pool.clone());
    let app = crate::app(state.clone(), Default::default());
    let (general, admitted) =
        tokio::join!(hold_all(&pools.general), hold_all(&pools.send_admitted));
    let path = send_path(org, channel);
    for credential in [Some(expired.as_str()), Some(revoked.as_str()), None] {
        denied(
            attempt(&app, &path, credential, Value::Null).await,
            StatusCode::UNAUTHORIZED,
            "invalid credentials",
        )
        .await;
    }
    let valid = input(Uuid::new_v4(), "Authorized control");
    for (path, credential) in [
        (path.clone(), &outsider),
        (path.clone(), &inactive),
        (send_path(Uuid::new_v4(), channel), &token),
    ] {
        denied(
            attempt(&app, &path, Some(credential), valid.clone()).await,
            StatusCode::NOT_FOUND,
            "organization_unavailable",
        )
        .await;
        denied(
            attempt(
                &app,
                &path,
                Some(credential),
                json!({"client_message_id": Uuid::new_v4(), "body": ""}),
            )
            .await,
            StatusCode::BAD_REQUEST,
            "invalid input",
        )
        .await;
    }
    for path in [send_path("bad-org", channel), send_path(org, "bad-channel")] {
        denied(
            attempt(&app, &path, Some(&token), valid.clone()).await,
            StatusCode::BAD_REQUEST,
            "invalid input",
        )
        .await;
    }
    assert_no_send(&pool, &state, org).await;
    drop((general, admitted));
    assert_eq!(sent(&app, &token, channel, valid).await["created_seq"], 1);
    state.message_delivery.drained().await;
}

#[fukulow_test::test]
async fn saturated_preflight_share_fails_closed_after_pre_database_denials(pool: PgPool) {
    let (setup, org, sender, public, token) = fixture(&pool).await;
    let private = Uuid::new_v4();
    channel(&pool, org, private, sender, true).await;
    let outsider = member(&pool, org, Uuid::new_v4()).await;
    let peer = Uuid::new_v4();
    member(&pool, org, peer).await;
    let response = request(
        &setup,
        "POST",
        "/api/v1/dms",
        &token,
        json!({"member_id": peer}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let dm = Uuid::parse_str(body(response).await["id"].as_str().unwrap()).unwrap();
    let archived = Uuid::new_v4();
    channel(&pool, org, archived, sender, false).await;
    sqlx::query("UPDATE channels SET archived_at=now() WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(archived)
        .execute(&pool)
        .await
        .unwrap();
    let revoked = member(&pool, org, Uuid::new_v4()).await;
    expire_or_revoke(&pool, &revoked, false).await;
    let other_org = organization(&pool).await;
    let foreign_channel = Uuid::new_v4();
    let foreign_member = Uuid::new_v4();
    let foreign = member(&pool, other_org, foreign_member).await;
    channel(&pool, other_org, foreign_channel, foreign_member, false).await;
    let inactive_id = Uuid::new_v4();
    let inactive = member(&pool, org, inactive_id).await;
    sqlx::query("UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(inactive_id)
        .execute(&pool)
        .await
        .unwrap();
    let guest_id = Uuid::new_v4();
    let guest = member(&pool, org, guest_id).await;
    sqlx::query("UPDATE users SET role='guest' WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(guest_id)
        .execute(&pool)
        .await
        .unwrap();
    let former_id = Uuid::new_v4();
    let former = member(&pool, org, former_id).await;
    for sql in [
        "INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)",
        "DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3",
    ] {
        sqlx::query(sql)
            .bind(org)
            .bind(private)
            .bind(former_id)
            .execute(&pool)
            .await
            .unwrap();
    }

    let state = short_preflight(&pool).await;
    let app = crate::app(state.clone(), Default::default());
    let held = hold_all(&state.send_preflight_pool).await;
    let path = send_path(org, private);
    let value = input(Uuid::new_v4(), "No charge before Auth");
    denied(
        attempt(&app, &path, None, value.clone()).await,
        StatusCode::UNAUTHORIZED,
        "invalid credentials",
    )
    .await;
    denied(
        attempt(
            &app,
            &send_path("bad-org", private),
            Some(&token),
            value.clone(),
        )
        .await,
        StatusCode::BAD_REQUEST,
        "invalid input",
    )
    .await;
    let denials = [
        (
            path.clone(),
            &revoked,
            StatusCode::UNAUTHORIZED,
            "invalid credentials",
        ),
        (
            path.clone(),
            &outsider,
            StatusCode::NOT_FOUND,
            "channel not found",
        ),
        (
            path.clone(),
            &former,
            StatusCode::NOT_FOUND,
            "channel not found",
        ),
        (
            path.clone(),
            &inactive,
            StatusCode::NOT_FOUND,
            "organization_unavailable",
        ),
        (
            path.clone(),
            &foreign,
            StatusCode::NOT_FOUND,
            "organization_unavailable",
        ),
        (
            send_path(org, foreign_channel),
            &token,
            StatusCode::NOT_FOUND,
            "channel not found",
        ),
        (
            send_path(org, public),
            &guest,
            StatusCode::NOT_FOUND,
            "channel not found",
        ),
        (
            send_path(org, dm),
            &outsider,
            StatusCode::NOT_FOUND,
            "channel not found",
        ),
        (
            send_path(org, archived),
            &token,
            StatusCode::CONFLICT,
            "channel_archived",
        ),
        (
            send_path(org, "bad-channel"),
            &token,
            StatusCode::BAD_REQUEST,
            "invalid input",
        ),
    ];
    assert_preflight_unavailable(attempt(&app, &path, Some(&token), value.clone()).await).await;
    for (path, credential, _, _) in &denials {
        assert_preflight_unavailable(attempt(&app, path, Some(credential), value.clone()).await)
            .await;
    }
    assert_no_send(&pool, &state, org).await;
    assert_no_send(&pool, &state, other_org).await;
    drop(held);

    // The same DB-backed requests recover their precise denials while the other shares are full.
    let pools = app_pools(state.pool.clone());
    let (general, admitted) =
        tokio::join!(hold_all(&pools.general), hold_all(&pools.send_admitted));
    for (path, credential, status, error) in denials {
        denied(
            attempt(&app, &path, Some(credential), value.clone()).await,
            status,
            error,
        )
        .await;
    }
    denied(
        attempt(&app, &path, Some(&revoked), Value::Null).await,
        StatusCode::UNAUTHORIZED,
        "invalid credentials",
    )
    .await;
    for credential in [&foreign, &inactive, &outsider, &former] {
        denied(
            attempt(
                &app,
                &path,
                Some(credential),
                json!({"client_message_id":Uuid::new_v4(),"body":""}),
            )
            .await,
            StatusCode::BAD_REQUEST,
            "invalid input",
        )
        .await;
    }
    assert_no_send(&pool, &state, org).await;
    assert_no_send(&pool, &state, other_org).await;
    drop((general, admitted));
    assert_eq!(sent(&app, &token, private, value).await["created_seq"], 1);
    state.message_delivery.drained().await;
    state.send_preflight_pool.close().await;
}

#[fukulow_test::test]
async fn cancelling_send_auth_discards_preflight_checkout_without_charging(pool: PgPool) {
    let (_, org, _, channel, token) = fixture(&pool).await;
    let state = AppState::for_test(pool.clone()).await;
    state.message_delivery.send_limiter.enforce();
    let app = crate::app(state.clone(), Default::default());
    let preflight = &state.send_preflight_pool;
    assert_eq!(preflight.options().get_max_connections(), 1);
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(preflight)
        .await
        .unwrap();

    let mut lock = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE account_sessions IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();
    let value = input(Uuid::new_v4(), "Retry after cancellation");
    let sending = start_send(&app, &token, channel, value.clone());
    wait_blocked(
        &pool,
        Blocked::PidLockQuery(pid, "%FROM account_sessions s LEFT JOIN users%"),
        Count::Exactly(1),
        WAIT,
    )
    .await;
    sending.abort();
    assert!(sending.await.unwrap_err().is_cancelled());
    assert_eq!(
        preflight.size(),
        0,
        "unconfirmed snapshot must be discarded"
    );
    assert_no_send(&pool, &state, org).await;
    lock.rollback().await.unwrap();

    let replacement: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(preflight)
        .await
        .unwrap();
    assert_ne!(replacement, pid);
    assert_eq!(sent(&app, &token, channel, value).await["created_seq"], 1);
    state.message_delivery.drained().await;
}
