mod database_roles;

use super::support::{
    PASSWORD, app_state, body, request, router, setup, sign_in, sign_in_from, two_organizations,
};
use crate::test_support::TestPools;
use axum::http::StatusCode;
use fukulow_server::app;
use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

#[fukulow_test::test]
async fn auth_app_pool_enforces_organization_rls(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let state = app_state(pools.app.clone());
    let app_pool = state.pool.clone();
    let flags: (bool, bool) =
        sqlx::query_as("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user")
            .fetch_one(&app_pool)
            .await
            .unwrap();
    assert_eq!(flags, (false, false), "auth app role must enforce RLS");

    let (identity, other) = two_organizations(&pools.admin, &app(state, Default::default())).await;
    let organization = identity["organization"]["organization_id"]
        .as_str()
        .unwrap()
        .parse::<Uuid>()
        .unwrap();
    let mut transaction = scoped(&app_pool, organization).await;
    let visible: Vec<Uuid> = sqlx::query_scalar(
        "SELECT organization_id FROM organizations WHERE organization_id IN ($1, $2)",
    )
    .bind(organization)
    .bind(other)
    .fetch_all(&mut *transaction)
    .await
    .unwrap();
    assert_eq!(visible, [organization]);
}

#[fukulow_test::test]
async fn one_account_has_independent_members_and_roles_in_multiple_organizations(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let app = router(&pools.app);
    let (first, second) = two_organizations(&pools.admin, &app).await;
    let response = sign_in(&app, "", PASSWORD).await;
    assert_eq!(response.status(), StatusCode::OK);
    let session = body(response).await;
    assert_eq!(
        session["identity"]["organizations"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let auth = format!("Bearer {}", session["token"].as_str().unwrap());
    for (organization, name, role) in [
        (
            first["organization"]["organization_id"]
                .as_str()
                .unwrap()
                .parse::<Uuid>()
                .unwrap(),
            "Owner A",
            "owner",
        ),
        (second, "Owner B", "guest"),
    ] {
        let response = request(
            &app,
            "GET",
            &format!("/api/v1/orgs/{organization}/me"),
            Value::Null,
            &[("authorization", &auth)],
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let identity = body(response).await;
        assert_eq!(identity["member"]["name"], name);
        assert_eq!(identity["member"]["role"], role);
        assert!(identity["member"].get("email").is_none());
    }
}

#[fukulow_test::test]
async fn session_cannot_access_another_organization(admin: PgPool) {
    let app_pool = TestPools::new(admin).await.app;
    let identity = setup(&router(&app_pool)).await;
    check_tenant_denials(&app_pool, &identity).await;
}

async fn check_tenant_denials(app_pool: &PgPool, first: &Value) {
    let app = router(app_pool);
    let first_id = first["organization"]["organization_id"]
        .as_str()
        .unwrap()
        .parse::<Uuid>()
        .unwrap();
    let foreign = Uuid::new_v4();
    let account = Uuid::new_v4();
    let shared_id = first["member"]["id"]
        .as_str()
        .unwrap()
        .parse::<Uuid>()
        .unwrap();
    // Fixture SQL as the app role runs in each Organization's context (#314).
    let mut foreign_scoped = scoped(app_pool, foreign).await;
    sqlx::query("INSERT INTO organizations (organization_id,name) VALUES ($1,'Foreign')")
        .bind(foreign)
        .execute(&mut *foreign_scoped)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO accounts (id,email,password_hash) VALUES ($1,'foreign@example.com','unused')",
    )
    .bind(account)
    .execute(app_pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO users (organization_id,id,account_id,name,role) VALUES ($1,$2,$3,'Foreign member','owner')").bind(foreign).bind(shared_id).bind(account).execute(&mut *foreign_scoped).await.unwrap();
    foreign_scoped.commit().await.unwrap();
    let session = body(sign_in(&app, "", PASSWORD).await).await;
    let auth = format!("Bearer {}", session["token"].as_str().unwrap());
    let mut first_scoped = scoped(app_pool, first_id).await;
    let guard = additional_owner(&mut first_scoped, first_id).await;
    first_scoped.commit().await.unwrap();
    let mut refusal = None;
    for organization in [foreign, Uuid::new_v4(), first_id] {
        if organization == first_id {
            let mut first_scoped = scoped(app_pool, first_id).await;
            sqlx::query(
                "UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id<>$2",
            )
            .bind(first_id)
            .bind(guard)
            .execute(&mut *first_scoped)
            .await
            .unwrap();
            first_scoped.commit().await.unwrap();
        }
        for suffix in ["me", "channels", "ws"] {
            let response = request(
                &app,
                "GET",
                &format!("/api/v1/orgs/{organization}/{suffix}"),
                Value::Null,
                &[("authorization", &auth)],
            )
            .await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
            let error = body(response).await;
            assert_eq!(error["error"], "organization_unavailable");
            if let Some(expected) = &refusal {
                assert_eq!(&error, expected);
            } else {
                refusal = Some(error);
            }
        }
    }
    assert_eq!(
        request(
            &app,
            "GET",
            "/api/v1/me",
            Value::Null,
            &[("authorization", &auth)]
        )
        .await
        .status(),
        StatusCode::OK
    );
}

#[fukulow_test::test]
async fn multiple_organizations_do_not_make_account_sign_in_ambiguous(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let app = router(&pools.app);
    two_organizations(&pools.admin, &app).await;
    for _ in 0..6 {
        assert_eq!(
            sign_in_from(
                &app,
                "192.0.2.1:1234",
                None,
                "owner@example.com",
                PASSWORD,
                None
            )
            .await
            .status(),
            StatusCode::OK
        );
    }
}

// Generated once with argon2 0.5.3 defaults and the 16-byte salt
// b"0123456789abcdef"; do not regenerate with the dependency under test.

#[fukulow_test::test]
async fn duplicate_membership_is_rejected_and_member_identity_is_preserved(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    check_member_identity(&pools.app, &pools.admin).await;
}

/// A transaction with a transaction-local Organization context, so RLS admits
/// direct test SQL for that Organization as the app role (#314); a no-op for the owner.
async fn scoped(pool: &PgPool, organization: Uuid) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let mut transaction = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('fukulow.organization_id', $1::uuid::text, true)")
        .bind(organization)
        .execute(&mut *transaction)
        .await
        .unwrap();
    transaction
}

async fn check_member_identity(app_pool: &PgPool, member_pool: &PgPool) -> Value {
    let app = router(app_pool);
    let identity = setup(&app).await;
    let organization: Uuid = identity["organization"]["organization_id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let account: Uuid = sqlx::query_scalar("SELECT account_id FROM users WHERE organization_id=$1")
        .bind(organization)
        .fetch_one(&mut *scoped(member_pool, organization).await)
        .await
        .unwrap();
    let error=sqlx::query("INSERT INTO users (organization_id,id,account_id,name,role) VALUES ($1,$2,$3,'Duplicate','guest')").bind(organization).bind(Uuid::new_v4()).bind(account).execute(&mut *scoped(member_pool, organization).await).await.unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("23505")
    );
    assert!(
        sqlx::query("DELETE FROM users WHERE organization_id=$1")
            .bind(organization)
            .execute(&mut *scoped(member_pool, organization).await)
            .await
            .is_err()
    );
    let mut transaction = scoped(member_pool, organization).await;
    let guard = additional_owner(&mut transaction, organization).await;
    transaction.commit().await.unwrap();
    let mut transaction = scoped(member_pool, organization).await;
    sqlx::query("UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id<>$2")
        .bind(organization)
        .bind(guard)
        .execute(&mut *transaction)
        .await
        .unwrap();
    transaction.commit().await.unwrap();
    let mut transaction = scoped(member_pool, organization).await;
    sqlx::query("UPDATE users SET deactivated_at=NULL WHERE organization_id=$1 AND id<>$2")
        .bind(organization)
        .bind(guard)
        .execute(&mut *transaction)
        .await
        .unwrap();
    transaction.commit().await.unwrap();
    let (member, revision): (Uuid, i64) = sqlx::query_as(
        "SELECT id,membership_revision FROM users WHERE organization_id=$1 AND id<>$2",
    )
    .bind(organization)
    .bind(guard)
    .fetch_one(&mut *scoped(member_pool, organization).await)
    .await
    .unwrap();
    assert_eq!(member.to_string(), identity["member"]["id"]);
    assert_eq!(revision, 1);
    identity
}

#[fukulow_test::test]
async fn member_truncate_is_refused_and_preserves_history(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let app = router(&pools.app);
    let identity = setup(&app).await;
    check_member_truncate(&pools.admin, &identity, "P0001").await;
}

async fn check_member_truncate(member_pool: &PgPool, identity: &Value, expected_code: &str) {
    let error = sqlx::query("TRUNCATE users CASCADE")
        .execute(member_pool)
        .await
        .unwrap_err();
    let error = error.as_database_error().unwrap();
    assert_eq!(error.code().as_deref(), Some(expected_code));
    if expected_code == "P0001" {
        assert!(
            error
                .message()
                .contains("Member rows must never be truncated")
        );
    }
    // check_member_identity adds a guard Owner (#221 last-Owner rule): look up the setup Member.
    let member: Uuid = identity["member"]["id"].as_str().unwrap().parse().unwrap();
    let organization: Uuid = identity["organization"]["organization_id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let preserved: bool = sqlx::query_scalar("SELECT EXISTS (SELECT FROM users WHERE id = $1)")
        .bind(member)
        .fetch_one(&mut *scoped(member_pool, organization).await)
        .await
        .unwrap();
    assert!(preserved);
}

#[fukulow_test::test]
async fn app_role_denies_ddl_and_both_memberships_and_preserves_member_and_tenant_protection(
    pool: PgPool,
) {
    database_roles::check_app_role(pool).await;
}

async fn additional_owner(connection: &mut sqlx::PgConnection, organization: Uuid) -> Uuid {
    let account = Uuid::new_v4();
    let member = Uuid::new_v4();
    sqlx::query("INSERT INTO accounts (id,email,password_hash) VALUES ($1,$2,'unused')")
        .bind(account)
        .bind(format!("{account}@test.invalid"))
        .execute(&mut *connection)
        .await
        .unwrap();
    sqlx::query("INSERT INTO users (organization_id,id,account_id,name,role) VALUES ($1,$2,$3,'Other Owner','owner')").bind(organization).bind(member).bind(account).execute(&mut *connection).await.unwrap();
    member
}
