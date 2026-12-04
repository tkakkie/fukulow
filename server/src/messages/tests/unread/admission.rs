use super::*;
use crate::{
    messages::unread::admission::ChannelListAdmission,
    test_support::{Blocked, Count, eventually, poll_until, wait_blocked},
};
use std::{future::poll_fn, task::Poll, time::Duration};
use tokio::{task::JoinHandle, time::timeout};

const TEST_DEADLINE: Duration = Duration::from_secs(5);

fn list_path(org: impl std::fmt::Display) -> String {
    format!("/api/v1/orgs/{org}/channels")
}

async fn get(app: &Router, path: &str, token: Option<&str>) -> axum::response::Response {
    let mut request = Request::get(path);
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    app.clone()
        .oneshot(request.body(Body::empty()).unwrap())
        .await
        .unwrap()
}

fn start_get(app: &Router, path: String, token: &str) -> JoinHandle<axum::response::Response> {
    let app = app.clone();
    let token = token.to_owned();
    tokio::spawn(async move { get(&app, &path, Some(&token)).await })
}

async fn assert_refusal(response: axum::response::Response, error: &str) {
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert!(
        (1..=5).contains(
            &response.headers()[header::RETRY_AFTER]
                .to_str()
                .unwrap()
                .parse::<u64>()
                .unwrap()
        )
    );
    assert_eq!(body(response).await, json!({"error": error}));
}

async fn make_session_unusable(pool: &PgPool, token: &str, expire: bool) {
    let sql = if expire {
        "UPDATE account_sessions SET expires_at = now() - interval '1 second' WHERE token_hash = $1"
    } else {
        "DELETE FROM account_sessions WHERE token_hash = $1"
    };
    let result = sqlx::query(sql)
        .bind(Sha256::digest(token.as_bytes()).to_vec())
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(result.rows_affected(), 1);
}

#[fukulow_test::test]
async fn saturated_list_admission_preserves_session_and_organization_denials(pool: PgPool) {
    let (_, org, owner_id, public, owner) = fixture(&pool).await;
    let outsider_org = organization(&pool).await;
    let outsider = member(&pool, outsider_org, Uuid::new_v4()).await;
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
    make_session_unusable(&pool, &expired, true).await;
    make_session_unusable(&pool, &revoked, false).await;

    let mut state = AppState::for_test(pool.clone()).await;
    state.channel_list_admission = ChannelListAdmission::test_with_limit(1);
    let gate = state.channel_list_admission.clone();
    let mut delivery = state.message_delivery.queue(org, (owner_id, 0), 256);
    delivery.subscribe(public);
    let app = crate::app(state.clone(), Default::default());
    let holder = gate.enter(org, owner_id).await.ok().unwrap();
    let mut waiters = Vec::new();
    for _ in 0..8 {
        let mut waiter = Box::pin(gate.enter(org, owner_id));
        poll_fn(|cx| {
            assert!(waiter.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        waiters.push(waiter);
    }
    assert_eq!(gate.test_occupancy(), (1, 8));

    let path = list_path(org);
    let malformed_org = list_path("bad-id");
    let bad_query = format!("{path}?archived=invalid");
    let stale_generation = format!("{path}?history_generation={}", Uuid::new_v4());
    let unavailable_org = list_path(Uuid::new_v4());
    for (path, credential, status, error, acquisitions) in [
        (
            &malformed_org,
            None,
            StatusCode::UNAUTHORIZED,
            "invalid credentials",
            0,
        ),
        (
            &malformed_org,
            Some(expired.as_str()),
            StatusCode::BAD_REQUEST,
            "invalid input",
            0,
        ),
        (
            &bad_query,
            Some(expired.as_str()),
            StatusCode::UNAUTHORIZED,
            "invalid credentials",
            1,
        ),
        (
            &path,
            Some(revoked.as_str()),
            StatusCode::UNAUTHORIZED,
            "invalid credentials",
            1,
        ),
        (
            &bad_query,
            Some(outsider.as_str()),
            StatusCode::NOT_FOUND,
            "organization_unavailable",
            1,
        ),
        (
            &bad_query,
            Some(inactive.as_str()),
            StatusCode::NOT_FOUND,
            "organization_unavailable",
            1,
        ),
        (
            &unavailable_org,
            Some(owner.as_str()),
            StatusCode::NOT_FOUND,
            "organization_unavailable",
            1,
        ),
        (
            &bad_query,
            Some(owner.as_str()),
            StatusCode::BAD_REQUEST,
            "invalid input",
            1,
        ),
    ] {
        let (response, checked_out) =
            crate::database::test_acquisitions(get(&app, path, credential)).await;
        assert_eq!(response.status(), status, "{path}");
        assert!(!response.headers().contains_key(header::RETRY_AFTER));
        assert_eq!(body(response).await, json!({"error": error}));
        assert_eq!(checked_out, acquisitions);
        assert_eq!(gate.test_occupancy(), (1, 8));
    }

    for path in [&stale_generation, &format!("{path}?archived=true")] {
        let (response, checked_out) =
            crate::database::test_acquisitions(get(&app, path, Some(&owner))).await;
        assert_refusal(response, "channel list admission unavailable").await;
        assert_eq!(checked_out, 1, "only Auth may acquire a connection");
        assert_eq!(gate.test_occupancy(), (1, 8));
    }
    assert_eq!(
        get(&app, &format!("{path}/{public}/topics"), Some(&owner))
            .await
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        get(&app, &format!("/api/v1/orgs/{org}/startup"), Some(&owner))
            .await
            .status(),
        StatusCode::OK
    );
    let counts: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM messages WHERE organization_id=$1),
                (SELECT count(*) FROM channel_message_sequences WHERE organization_id=$1),
                (SELECT count(*) FROM channel_log WHERE organization_id=$1)",
    )
    .bind(org)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(counts, (0, 0, 0));
    state.message_delivery.flush().await;
    assert!(delivery.events.try_recv().is_err());

    drop(waiters);
    drop(holder);
    let response = get(&app, &stale_generation, Some(&owner)).await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert_eq!(
        body(response).await,
        json!({"error": "history_generation_changed"})
    );
    assert_eq!(
        get(&app, &path, Some(&owner)).await.status(),
        StatusCode::OK
    );
    assert_eq!(gate.test_occupancy(), (0, 0));
}

#[fukulow_test::test]
async fn queued_list_keeps_private_channels_hidden_from_nonmembers(pool: PgPool) {
    let (_, org, owner_id, public, owner) = fixture(&pool).await;
    let private = Uuid::new_v4();
    channel(&pool, org, private, owner_id, true).await;
    let viewer = member(&pool, org, Uuid::new_v4()).await;
    let guest_id = Uuid::new_v4();
    let guest = member(&pool, org, guest_id).await;
    sqlx::query("UPDATE users SET role='guest' WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(guest_id)
        .execute(&pool)
        .await
        .unwrap();

    let mut state = AppState::for_test(pool).await;
    state.channel_list_admission = ChannelListAdmission::test_with_limit(1);
    let gate = state.channel_list_admission.clone();
    let app = crate::app(state, Default::default());
    let holder = gate.enter(org, owner_id).await.ok().unwrap();
    let waiter = start_get(&app, list_path(org), &viewer);
    eventually(TEST_DEADLINE, || gate.test_occupancy() == (1, 1)).await;
    drop(holder);
    let response = timeout(TEST_DEADLINE, waiter).await.unwrap().unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let listed = body(response).await;
    assert_eq!(listed["channels"].as_array().unwrap().len(), 1);
    assert_eq!(listed["channels"][0]["id"], json!(public));
    let granted = channels(&app, &owner).await;
    assert_eq!(granted["channels"].as_array().unwrap().len(), 2);
    assert!(
        granted["channels"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == json!(private))
    );
    assert_eq!(channels(&app, &guest).await["channels"], json!([]));
    assert_eq!(gate.test_occupancy(), (0, 0));
}

#[fukulow_test::test]
async fn cancelling_queued_or_running_http_lists_releases_admission_and_discards_checkout(
    pool: PgPool,
) {
    let (_, org, _, _, owner) = fixture(&pool).await;
    let mut state = AppState::for_test(pool.clone()).await;
    state.channel_list_admission = ChannelListAdmission::test_with_limit(1);
    let gate = state.channel_list_admission.clone();
    let app = crate::app(state, Default::default());

    let mut blocker = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE channels IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let holder = start_get(&app, list_path(org), &owner);
    wait_blocked(
        &pool,
        Blocked::Relation("channels"),
        Count::Exactly(1),
        TEST_DEADLINE,
    )
    .await;
    let blocked_pid: i32 = sqlx::query_scalar(
        "SELECT pid FROM pg_locks WHERE NOT granted AND relation = 'channels'::regclass
         AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    let waiter = start_get(&app, list_path(org), &owner);
    eventually(TEST_DEADLINE, || gate.test_occupancy() == (1, 1)).await;
    waiter.abort();
    assert!(waiter.await.unwrap_err().is_cancelled());
    assert_eq!(gate.test_occupancy(), (1, 0));

    holder.abort();
    assert!(holder.await.unwrap_err().is_cancelled());
    assert_eq!(gate.test_occupancy(), (0, 0));
    blocker.rollback().await.unwrap();
    poll_until(TEST_DEADLINE, async || {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid=$1)")
                .bind(blocked_pid)
                .fetch_one(&pool)
                .await
                .unwrap();
        (!exists).then_some(())
    })
    .await
    .unwrap();
    assert_eq!(
        get(&app, &list_path(org), Some(&owner)).await.status(),
        StatusCode::OK
    );
}

#[fukulow_test::test]
async fn shutdown_refuses_new_http_lists_and_lets_queued_lists_expire(pool: PgPool) {
    let (_, org, owner_id, _, owner) = fixture(&pool).await;
    let mut state = AppState::for_test(pool).await;
    state.channel_list_admission = ChannelListAdmission::test_with_limit(1);
    let gate = state.channel_list_admission.clone();
    let shutdown = state.shutdown.clone();
    let app = crate::app(state, Default::default());
    let holder = gate.enter(org, owner_id).await.ok().unwrap();
    let waiter = start_get(&app, list_path(org), &owner);
    eventually(TEST_DEADLINE, || gate.test_occupancy() == (1, 1)).await;
    shutdown.begin();

    assert_refusal(get(&app, &list_path(org), None).await, "shutting_down").await;
    let response = timeout(TEST_DEADLINE, waiter).await.unwrap().unwrap();
    assert_refusal(response, "channel list admission unavailable").await;
    assert_eq!(gate.test_occupancy(), (1, 0));
    drop(holder);
    assert_eq!(gate.test_occupancy(), (0, 0));
}
