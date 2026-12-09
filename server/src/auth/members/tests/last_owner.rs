use crate::{
    AppState,
    auth::{
        Role, deactivate_member,
        members::test_support::{account, body, org, req},
    },
};
use axum::http::StatusCode;
use serde_json::json;

#[fukulow_test::test]
async fn last_owner_demotion_and_deactivation_are_rejected_with_concurrent_positive_control(
    pool: sqlx::PgPool,
) {
    let org = org(&pool).await;
    let (id, member, _, owner) = account(&pool, org, Role::Owner).await;
    let app = crate::app(AppState::for_test(pool.clone()).await, Default::default());
    let path = format!("/api/v1/orgs/{org}/members/{member}/role");
    let r = req(&app, "PATCH", &path, Some(&owner), json!({"role":"admin"})).await;
    assert_eq!(r.status(), StatusCode::CONFLICT);
    assert_eq!(body(r).await["error"], "last_owner");
    assert!(
        deactivate_member(&AppState::for_test(pool.clone()).await, org, id)
            .await
            .is_err()
    );
    let (_, member2, _, owner2) = account(&pool, org, Role::Owner).await;
    let path2 = format!("/api/v1/orgs/{org}/members/{member2}/role");
    let (a, b) = tokio::join!(
        req(&app, "PATCH", &path, Some(&owner), json!({"role":"member"})),
        req(
            &app,
            "PATCH",
            &path2,
            Some(&owner2),
            json!({"role":"member"})
        )
    );
    assert_eq!(
        u8::from(a.status() == StatusCode::OK) + u8::from(b.status() == StatusCode::OK),
        1
    );
    let owners:i64=sqlx::query_scalar("SELECT count(*) FROM users WHERE organization_id=$1 AND role='owner' AND deactivated_at IS NULL").bind(org).fetch_one(&pool).await.unwrap();
    assert_eq!(owners, 1);
}

#[fukulow_test::test]
async fn last_owner_guard_rejects_stale_repeatable_read_snapshots_and_direct_sql_transitions(
    pool: sqlx::PgPool,
) {
    let org = org(&pool).await;
    let (_, a, _, _) = account(&pool, org, Role::Owner).await;
    let (_, b, _, _) = account(&pool, org, Role::Owner).await;
    let mut stale = pool
        .begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ")
        .await
        .unwrap();
    let owners: i64 =
        sqlx::query_scalar("SELECT count(*) FROM users WHERE organization_id=$1 AND role='owner'")
            .bind(org)
            .fetch_one(&mut *stale)
            .await
            .unwrap();
    assert_eq!(owners, 2);
    sqlx::query("UPDATE users SET role='member' WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(a)
        .execute(&pool)
        .await
        .unwrap();
    let error = sqlx::query("UPDATE users SET role='admin' WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(b)
        .execute(&mut *stale)
        .await
        .unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("40001")
    );
    stale.rollback().await.unwrap();
    let error =
        sqlx::query("UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2")
            .bind(org)
            .bind(b)
            .execute(&pool)
            .await
            .unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().constraint(),
        Some("users_last_owner")
    );
    sqlx::query("UPDATE users SET role='owner' WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(a)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(b)
        .execute(&pool)
        .await
        .unwrap();
    let owners:i64=sqlx::query_scalar("SELECT count(*) FROM users WHERE organization_id=$1 AND role='owner' AND deactivated_at IS NULL").bind(org).fetch_one(&pool).await.unwrap();
    assert_eq!(owners, 1);
}
