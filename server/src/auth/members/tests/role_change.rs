use crate::{
    AppState,
    auth::{
        Role, deactivate_member,
        members::test_support::{account, body, org, org_fn, req},
    },
};
use axum::http::StatusCode;
use serde_json::json;
use uuid::Uuid;

#[fukulow_test::test]
async fn role_change_unknown_foreign_and_inactive_targets_deny_with_active_positive_control(
    pool: sqlx::PgPool,
) {
    let org = org(&pool).await;
    let other = org_fn(&pool).await;
    let (_, _, _, owner) = account(&pool, org, Role::Owner).await;
    let (account_id, inactive, _, _) = account(&pool, org, Role::Member).await;
    let (_, foreign, _, _) = account(&pool, other, Role::Member).await;
    let (_, active, _, _) = account(&pool, org, Role::Member).await;
    let state = AppState::for_test(pool.clone()).await;
    let app = crate::app(state.clone(), Default::default());
    deactivate_member(&state, org, account_id).await.unwrap();
    for id in [Uuid::new_v4(), foreign, inactive] {
        let r = req(
            &app,
            "PATCH",
            &format!("/api/v1/orgs/{org}/members/{id}/role"),
            Some(&owner),
            json!({"role":"guest"}),
        )
        .await;
        assert_eq!(r.status(), StatusCode::NOT_FOUND);
        assert_eq!(body(r).await, json!({"error":"member_not_found"}));
    }
    let r = req(
        &app,
        "PATCH",
        &format!("/api/v1/orgs/{org}/members/{active}/role"),
        Some(&owner),
        json!({"role":"guest"}),
    )
    .await;
    assert_eq!(r.status(), StatusCode::OK);
    assert_eq!(body(r).await["role"], "guest");
}
