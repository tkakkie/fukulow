use super::{
    super::*, AcceptInviteRequest, CreateInviteRequest, InviteAuth, accept_invite, create_invite,
};
use crate::auth::members::test_support::{account, body, captured_auth, org, org_fn, req};
use crate::test_support::{Blocked, Count, wait_blocked};
use axum::{Router, body::Body, http::Request};
use serde_json::{Value, json};
use tower::ServiceExt;

mod acceptance;
mod management;
mod stale_session;
mod text_input;

async fn invite(app: &Router, org: Uuid, owner: &str, email: &str, role: Role) -> Value {
    let r = req(
        app,
        "POST",
        &format!("/api/v1/orgs/{org}/invites"),
        Some(owner),
        json!({"email":email,"role":role}),
    )
    .await;
    assert_eq!(r.status(), StatusCode::CREATED);
    body(r).await
}
fn accept_input(invite: &Value, email: &str) -> Value {
    json!({"token":invite["token"],"email":email,"name":"Accepted"})
}

async fn assert_issuer_denied(
    app: &Router,
    pool: &sqlx::PgPool,
    org: Uuid,
    token: Option<&str>,
    input: Value,
) {
    let r = req(
        app,
        "POST",
        &format!("/api/v1/orgs/{org}/invites/accept"),
        token,
        input,
    )
    .await;
    assert_eq!(r.status(), StatusCode::FORBIDDEN);
    assert_eq!(body(r).await["error"], "invite_issuer_unauthorized");
    let consumed: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM invites WHERE organization_id=$1 AND accepted_at IS NOT NULL",
    )
    .bind(org)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(consumed, 0);
}

#[fukulow_test::test]
async fn invite_acceptance_denies_demoted_issuer_for_invited_role(pool: sqlx::PgPool) {
    let org = org(&pool).await;
    let (_, _, _, owner) = account(&pool, org, Role::Owner).await;
    let app = crate::app(AppState::for_test(pool.clone()).await, Default::default());
    for (initial, invited, current) in [
        (Role::Admin, Role::Admin, Role::Member),
        (Role::Owner, Role::Owner, Role::Admin),
    ] {
        let (_, issuer, _, token) = account(&pool, org, initial).await;
        let email = format!("{issuer}@new.invalid");
        let i = invite(&app, org, &token, &email, invited).await;
        let created_by: Uuid =
            sqlx::query_scalar("SELECT created_by FROM invites WHERE organization_id=$1 AND id=$2")
                .bind(org)
                .bind(i["id"].as_str().unwrap().parse::<Uuid>().unwrap())
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(created_by, issuer);
        let r = req(
            &app,
            "PATCH",
            &format!("/api/v1/orgs/{org}/members/{issuer}/role"),
            Some(&owner),
            json!({"role":current}),
        )
        .await;
        assert_eq!(r.status(), StatusCode::OK);
        let mut input = accept_input(&i, &email);
        input["password"] = json!("test password with enough characters");
        assert_issuer_denied(&app, &pool, org, None, input).await;
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM accounts WHERE email=$1)")
                .bind(email)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(!exists);
    }
}

#[fukulow_test::test]
async fn invite_acceptance_denies_deactivated_issuer(pool: sqlx::PgPool) {
    let org = org(&pool).await;
    let other = org_fn(&pool).await;
    let (issuer, _, _, admin) = account(&pool, org, Role::Admin).await;
    let (target, _, email, token) = account(&pool, other, Role::Member).await;
    let state = AppState::for_test(pool.clone()).await;
    let app = crate::app(state.clone(), Default::default());
    let i = invite(&app, org, &admin, &email, Role::Admin).await;
    deactivate_member(&state, org, issuer).await.unwrap();
    assert_issuer_denied(&app, &pool, org, Some(&token), accept_input(&i, &email)).await;
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM users WHERE organization_id=$1 AND account_id=$2)",
    )
    .bind(org)
    .bind(target)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(!exists);
}

#[fukulow_test::test]
async fn invite_acceptance_denies_deactivated_issuer_self_reactivation(pool: sqlx::PgPool) {
    let org = org(&pool).await;
    let (issuer, member, email, token) = account(&pool, org, Role::Admin).await;
    let state = AppState::for_test(pool.clone()).await;
    let app = crate::app(state.clone(), Default::default());
    let i = invite(&app, org, &token, &email, Role::Admin).await;
    deactivate_member(&state, org, issuer).await.unwrap();
    assert_issuer_denied(&app, &pool, org, Some(&token), accept_input(&i, &email)).await;
    let inactive: bool = sqlx::query_scalar(
        "SELECT deactivated_at IS NOT NULL FROM users WHERE organization_id=$1 AND id=$2",
    )
    .bind(org)
    .bind(member)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(inactive);
}

#[fukulow_test::test]
async fn invite_acceptance_allows_currently_authorized_issuer(pool: sqlx::PgPool) {
    let org = org(&pool).await;
    let (_, _, _, admin) = account(&pool, org, Role::Admin).await;
    let app = crate::app(AppState::for_test(pool.clone()).await, Default::default());
    let email = "authorized@example.invalid";
    let i = invite(&app, org, &admin, email, Role::Admin).await;
    let mut input = accept_input(&i, email);
    input["password"] = json!("test password with enough characters");
    let r = req(
        &app,
        "POST",
        &format!("/api/v1/orgs/{org}/invites/accept"),
        None,
        input,
    )
    .await;
    assert_eq!(r.status(), StatusCode::OK);
    assert_eq!(body(r).await["member"]["role"], "admin");
}

#[fukulow_test::test]
async fn invite_acceptance_rechecks_issuer_after_waiting_for_organization_lock(pool: sqlx::PgPool) {
    let org = org(&pool).await;
    let other = org_fn(&pool).await;
    let (_, foreign_member, email, recipient) = account(&pool, other, Role::Member).await;
    let app = crate::app(AppState::for_test(pool.clone()).await, Default::default());
    for deactivate in [false, true] {
        let (_, issuer, _, token) = account(&pool, org, Role::Admin).await;
        let i = invite(&app, org, &token, &email, Role::Admin).await;
        let error =
            sqlx::query("UPDATE invites SET created_by=$3 WHERE organization_id=$1 AND id=$2")
                .bind(org)
                .bind(i["id"].as_str().unwrap().parse::<Uuid>().unwrap())
                .bind(foreign_member)
                .execute(&pool)
                .await
                .unwrap_err();
        assert_eq!(
            error.as_database_error().unwrap().code().as_deref(),
            Some("23503")
        );
        let mut tx = pool.begin().await.unwrap();
        organizations::lock_organization(&mut tx, org)
            .await
            .unwrap();
        sqlx::query("UPDATE users SET role='member',deactivated_at=CASE WHEN $3 THEN clock_timestamp() ELSE NULL END WHERE organization_id=$1 AND id=$2")
            .bind(org).bind(issuer).bind(deactivate).execute(&mut *tx).await.unwrap();
        let task = tokio::spawn({
            let app = app.clone();
            let pool = pool.clone();
            let recipient = recipient.clone();
            let input = accept_input(&i, &email);
            async move { assert_issuer_denied(&app, &pool, org, Some(&recipient), input).await }
        });
        wait_blocked(
            &pool,
            Blocked::LockQuery("SELECT organization_id FROM organizations%"),
            Count::AtLeast(1),
            std::time::Duration::from_secs(5),
        )
        .await;
        tx.commit().await.unwrap();
        task.await.unwrap();
    }
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM users WHERE organization_id=$1 AND account_id=(SELECT account_id FROM users WHERE organization_id=$2 AND id=$3)")
        .bind(org).bind(other).bind(foreign_member).fetch_one(&pool).await.unwrap();
    assert_eq!(count, 0);
}

#[fukulow_test::test]
async fn invite_acceptance_allows_demoted_issuer_with_authority_for_invited_role(
    pool: sqlx::PgPool,
) {
    let org = org(&pool).await;
    let other = org_fn(&pool).await;
    let (_, _, _, owner) = account(&pool, org, Role::Owner).await;
    let (_, issuer, _, token) = account(&pool, org, Role::Owner).await;
    let (_, _, email, recipient) = account(&pool, other, Role::Member).await;
    let app = crate::app(AppState::for_test(pool.clone()).await, Default::default());
    let i = invite(&app, org, &token, &email, Role::Admin).await;
    let r = req(
        &app,
        "PATCH",
        &format!("/api/v1/orgs/{org}/members/{issuer}/role"),
        Some(&owner),
        json!({"role":"admin"}),
    )
    .await;
    assert_eq!(r.status(), StatusCode::OK);
    let r = req(
        &app,
        "POST",
        &format!("/api/v1/orgs/{org}/invites/accept"),
        Some(&recipient),
        accept_input(&i, &email),
    )
    .await;
    assert_eq!(r.status(), StatusCode::OK);
    assert_eq!(body(r).await["member"]["role"], "admin");
}

#[fukulow_test::test]
async fn invite_existing_account_requires_signed_in_matching_account_and_is_single_use(
    pool: sqlx::PgPool,
) {
    let pools = crate::test_support::TestPools::new(pool).await;
    let pool = pools.admin;
    crate::database::test_support::context_policies(&pool).await;
    let org = org(&pool).await;
    let other = org_fn(&pool).await;
    let (_, _, _, owner) = account(&pool, org, Role::Owner).await;
    let (_, _, email, token) = account(&pool, other, Role::Member).await;
    let app = crate::app(
        AppState::for_test(pools.app.clone()).await,
        Default::default(),
    );
    let i = invite(&app, org, &owner, &email, Role::Admin).await;
    let hash: Vec<u8> =
        sqlx::query_scalar("SELECT token_hash FROM invites WHERE organization_id=$1 AND id=$2")
            .bind(org)
            .bind(i["id"].as_str().unwrap().parse::<Uuid>().unwrap())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(bool::from(hash.ct_eq(&Sha256::digest(
        i["token"].as_str().unwrap().as_bytes()
    ))));
    let input = accept_input(&i, &email);
    let path = format!("/api/v1/orgs/{org}/invites/accept");
    let r = req(&app, "POST", &path, None, input.clone()).await;
    assert_eq!(r.status(), StatusCode::CONFLICT);
    assert_eq!(body(r).await["error"], "invite_sign_in_required");
    let r = req(&app, "POST", &path, Some(&owner), input.clone()).await;
    assert_eq!(r.status(), StatusCode::FORBIDDEN);
    assert_eq!(body(r).await["error"], "invite_account_mismatch");
    assert_eq!(
        req(&app, "POST", &path, Some("invalid"), input.clone())
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let r = req(&app, "POST", &path, Some(&token), input.clone()).await;
    assert_eq!(r.status(), StatusCode::OK);
    assert_eq!(body(r).await["member"]["role"], "admin");
    assert_eq!(
        req(&app, "POST", &path, Some(&token), input).await.status(),
        StatusCode::NOT_FOUND
    );
    pools.app.close().await;
}

#[fukulow_test::test]
async fn invite_unknown_expired_used_foreign_and_wrong_email_deny_without_consuming(
    pool: sqlx::PgPool,
) {
    let org = org(&pool).await;
    let other = org_fn(&pool).await;
    let (_, _, _, owner) = account(&pool, org, Role::Owner).await;
    let (_, _, email, token) = account(&pool, other, Role::Member).await;
    let app = crate::app(AppState::for_test(pool.clone()).await, Default::default());
    let i = invite(&app, org, &owner, &email, Role::Guest).await;
    let path = format!("/api/v1/orgs/{org}/invites/accept");
    let wrong = accept_input(&i, "wrong@example.invalid");
    assert_eq!(
        req(&app, "POST", &path, Some(&token), wrong).await.status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("/api/v1/orgs/{other}/invites/accept"),
            Some(&token),
            accept_input(&i, &email)
        )
        .await
        .status(),
        StatusCode::NOT_FOUND
    );
    let mut wrong = accept_input(&i, &email);
    wrong["token"] = json!("0".repeat(64));
    assert_eq!(
        req(&app, "POST", &path, Some(&token), wrong).await.status(),
        StatusCode::NOT_FOUND
    );
    sqlx::query("UPDATE invites SET expires_at=now()-interval '1 second' WHERE organization_id=$1")
        .bind(org)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        req(&app, "POST", &path, Some(&token), accept_input(&i, &email))
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    let i = invite(&app, org, &owner, &email, Role::Guest).await;
    assert_eq!(
        req(&app, "POST", &path, Some(&token), accept_input(&i, &email))
            .await
            .status(),
        StatusCode::OK
    );
    let consumed: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM invites WHERE organization_id=$1 AND accepted_at IS NOT NULL",
    )
    .bind(org)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(consumed, 1);
}

#[fukulow_test::test]
async fn new_account_acceptance_is_atomic_and_concurrent_consumption_has_one_winner(
    pool: sqlx::PgPool,
) {
    let pools = crate::test_support::TestPools::new(pool).await;
    let pool = pools.admin;
    crate::database::test_support::context_policies(&pool).await;
    let org = org(&pool).await;
    let (_, _, _, owner) = account(&pool, org, Role::Owner).await;
    let app = crate::app(
        AppState::for_test(pools.app.clone()).await,
        Default::default(),
    );
    let email = "new@example.invalid";
    let i = invite(&app, org, &owner, email, Role::Member).await;
    let path = format!("/api/v1/orgs/{org}/invites/accept");
    let mut input = accept_input(&i, email);
    input["password"] = json!("short");
    assert_eq!(
        req(&app, "POST", &path, None, input.clone()).await.status(),
        StatusCode::BAD_REQUEST
    );
    input["password"] = json!("test password with enough characters");
    let (a, b) = tokio::join!(
        req(&app, "POST", &path, None, input.clone()),
        req(&app, "POST", &path, None, input)
    );
    assert_eq!(
        u8::from(a.status() == StatusCode::OK) + u8::from(b.status() == StatusCode::OK),
        1
    );
    let accounts: i64 = sqlx::query_scalar("SELECT count(*) FROM accounts WHERE email=$1")
        .bind(email)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(accounts, 1);
    let stored: String = sqlx::query_scalar("SELECT password_hash FROM accounts WHERE email=$1")
        .bind(email)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(stored.starts_with("$argon2"));
    let memberships:i64=sqlx::query_scalar("SELECT count(*) FROM users u JOIN accounts a ON a.id=u.account_id WHERE organization_id=$1 AND email=$2").bind(org).bind(email).fetch_one(&pool).await.unwrap();
    assert_eq!(memberships, 1);
    pools.app.close().await;
}

#[fukulow_test::test]
async fn reinvite_reuses_member_row_without_restoring_channel_grants_or_changing_active_roles(
    pool: sqlx::PgPool,
) {
    let org = org(&pool).await;
    let (_, _, _, owner) = account(&pool, org, Role::Owner).await;
    let (id, member, email, token) = account(&pool, org, Role::Member).await;
    let channel = Uuid::new_v4();
    sqlx::query("INSERT INTO channels (organization_id,id,name,visibility) VALUES ($1,$2,'Private','private')").bind(org).bind(channel).execute(&pool).await.unwrap();
    sqlx::query(
        "INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)",
    )
    .bind(org)
    .bind(channel)
    .bind(member)
    .execute(&pool)
    .await
    .unwrap();
    let app = crate::app(AppState::for_test(pool.clone()).await, Default::default());
    let path = format!("/api/v1/orgs/{org}/invites/accept");
    let i = invite(&app, org, &owner, &email, Role::Guest).await;
    assert_eq!(
        req(&app, "POST", &path, Some(&token), accept_input(&i, &email))
            .await
            .status(),
        StatusCode::CONFLICT
    );
    let role: Role =
        sqlx::query_scalar("SELECT role FROM users WHERE organization_id=$1 AND id=$2")
            .bind(org)
            .bind(member)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(role, Role::Member);
    deactivate_member(&AppState::for_test(pool.clone()).await, org, id)
        .await
        .unwrap();
    let r = req(&app, "POST", &path, Some(&token), accept_input(&i, &email)).await;
    assert_eq!(r.status(), StatusCode::OK);
    let r = body(r).await;
    assert_eq!(r["member"]["id"], member.to_string());
    assert_eq!(r["member"]["role"], "guest");
    let response = req(
        &app,
        "GET",
        &format!("/api/v1/orgs/{org}/channels/{channel}/messages"),
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let revision: i64 = sqlx::query_scalar(
        "SELECT membership_revision FROM users WHERE organization_id=$1 AND id=$2",
    )
    .bind(org)
    .bind(member)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(revision, 1);
}

#[fukulow_test::test]
async fn queued_invite_expiry_and_new_account_uniqueness_race_never_attach_by_email(
    pool: sqlx::PgPool,
) {
    let org = org(&pool).await;
    let other = org_fn(&pool).await;
    let (_, _, _, owner) = account(&pool, org, Role::Owner).await;
    let (_, _, _, other_owner) = account(&pool, other, Role::Owner).await;
    let app = crate::app(AppState::for_test(pool.clone()).await, Default::default());
    let email = "race@example.invalid";
    let a = invite(&app, org, &owner, email, Role::Member).await;
    let b = invite(&app, other, &other_owner, email, Role::Guest).await;
    let mut input_a = accept_input(&a, email);
    input_a["password"] = json!("test password with enough characters");
    let mut input_b = accept_input(&b, email);
    input_b["password"] = json!("another password with enough characters");
    let path_a = format!("/api/v1/orgs/{org}/invites/accept");
    let path_b = format!("/api/v1/orgs/{other}/invites/accept");
    let (a, b) = tokio::join!(
        req(&app, "POST", &path_a, None, input_a),
        req(&app, "POST", &path_b, None, input_b)
    );
    let mut statuses = [a.status().as_u16(), b.status().as_u16()];
    statuses.sort();
    assert_eq!(statuses, [200, 409]);
    let memberships: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM users u JOIN accounts a ON a.id=u.account_id WHERE a.email=$1",
    )
    .bind(email)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(memberships, 1);
    let (_, _, email, token) = account(&pool, other, Role::Member).await;
    let i = invite(&app, org, &owner, &email, Role::Member).await;
    let invite_id = i["id"].as_str().unwrap().parse::<Uuid>().unwrap();
    let mut tx = pool.begin().await.unwrap();
    let blocker: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    organizations::lock_organization(&mut tx, org)
        .await
        .unwrap();
    let task = tokio::spawn({
        let app = app.clone();
        async move {
            req(
                &app,
                "POST",
                &format!("/api/v1/orgs/{org}/invites/accept"),
                Some(&token),
                accept_input(&i, &email),
            )
            .await
        }
    });
    wait_blocked(
        &pool,
        Blocked::LockQueryBehind(
            "SELECT organization_id FROM organizations%FOR NO KEY UPDATE",
            blocker,
        ),
        Count::Exactly(1),
        std::time::Duration::from_secs(5),
    )
    .await;
    sqlx::query(
        "UPDATE invites SET expires_at=clock_timestamp() WHERE organization_id=$1 AND id=$2",
    )
    .bind(org)
    .bind(invite_id)
    .execute(&pool)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(task.await.unwrap().status(), StatusCode::NOT_FOUND);
}

#[fukulow_test::test]
async fn invite_acceptance_uses_configured_web_cookie_and_never_downgrades_invalid_credentials(
    pool: sqlx::PgPool,
) {
    let org = org(&pool).await;
    let other = org_fn(&pool).await;
    let (_, _, _, owner) = account(&pool, org, Role::Owner).await;
    for secure in [true, false] {
        let app = crate::app(
            AppState {
                cookie_secure: secure,
                ..AppState::for_test(pool.clone()).await
            },
            Default::default(),
        );
        for name in [COOKIE, SECURE_COOKIE, "analytics"] {
            let (_, _, email, token) = account(&pool, other, Role::Member).await;
            let invite = invite(&app, org, &owner, &email, Role::Member).await;
            let r = app
                .clone()
                .oneshot(
                    Request::post(format!("/api/v1/orgs/{org}/invites/accept"))
                        .header(header::CONTENT_TYPE, "application/json")
                        .header(header::COOKIE, format!("{name}={token}"))
                        .body(Body::from(accept_input(&invite, &email).to_string()))
                        .unwrap(),
                )
                .await
                .unwrap();
            let expected = if name == cookie_name(secure) {
                StatusCode::OK
            } else if name == "analytics" {
                StatusCode::CONFLICT
            } else {
                StatusCode::UNAUTHORIZED
            };
            assert_eq!(r.status(), expected);
        }
    }
}
