use crate::{
    AppState,
    auth::{
        Role,
        members::test_support::{account, body, org, org_fn, req},
    },
};
use axum::http::StatusCode;
use serde_json::{Value, json};

#[fukulow_test::test]
async fn members_invites_roles_and_capabilities_denial_matrix_has_positive_controls(
    pool: sqlx::PgPool,
) {
    let pools = crate::test_support::TestPools::new(pool).await;
    let pool = pools.admin;
    crate::database::test_support::context_policies(&pool).await;
    let org = org(&pool).await;
    let foreign = org_fn(&pool).await;
    let (_, target, _, _) = account(&pool, org, Role::Member).await;
    let (_, foreign_member, _, foreign_token) = account(&pool, foreign, Role::Owner).await;
    let app = crate::app(
        AppState::for_test(pools.app.clone()).await,
        Default::default(),
    );
    // A second Owner keeps the role-change positive control independent of last-Owner protection.
    account(&pool, org, Role::Owner).await;
    for role in crate::auth::ALL_ROLES {
        let (_, _, _, token) = account(&pool, org, role).await;
        let me = body(
            req(
                &app,
                "GET",
                &format!("/api/v1/orgs/{org}/me"),
                Some(&token),
                Value::Null,
            )
            .await,
        )
        .await;
        assert_eq!(
            me["organization"]["capabilities"]["can_invite"]["allowed"],
            matches!(role, Role::Owner | Role::Admin)
        );
        assert_eq!(
            me["organization"]["capabilities"]["can_manage_roles"]["allowed"],
            role == Role::Owner
        );
        let r = req(
            &app,
            "GET",
            &format!("/api/v1/orgs/{org}/members"),
            Some(&token),
            Value::Null,
        )
        .await;
        assert_eq!(r.status(), StatusCode::OK);
        assert!(
            body(r).await["members"]
                .as_array()
                .unwrap()
                .iter()
                .all(|m| m["id"] != foreign_member.to_string() && m.get("email").is_none())
        );
        for target_role in crate::auth::ALL_ROLES {
            let r = req(
                &app,
                "POST",
                &format!("/api/v1/orgs/{org}/invites"),
                Some(&token),
                json!({"email":"new@example.invalid","role":target_role}),
            )
            .await;
            assert_eq!(
                r.status(),
                if role == Role::Owner || (role == Role::Admin && target_role != Role::Owner) {
                    StatusCode::CREATED
                } else {
                    StatusCode::FORBIDDEN
                }
            );
        }
        let r = req(
            &app,
            "PATCH",
            &format!("/api/v1/orgs/{org}/members/{target}/role"),
            Some(&token),
            json!({"role":"member"}),
        )
        .await;
        assert_eq!(
            r.status(),
            if role == Role::Owner {
                StatusCode::OK
            } else {
                StatusCode::FORBIDDEN
            }
        );
        let r = req(
            &app,
            "PATCH",
            &format!("/api/v1/orgs/{org}/members/{foreign_member}/role"),
            Some(&token),
            json!({"role":"owner"}),
        )
        .await;
        assert_eq!(
            r.status(),
            if role == Role::Owner {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::FORBIDDEN
            }
        );
        let r = req(
            &app,
            "POST",
            &format!("/api/v1/orgs/{org}/channels"),
            Some(&token),
            json!({"name":format!("{role:?}"),"visibility":"public"}),
        )
        .await;
        assert_eq!(
            r.status(),
            if role == Role::Guest {
                StatusCode::FORBIDDEN
            } else {
                StatusCode::CREATED
            }
        );
        if role != Role::Guest {
            assert_eq!(
                body(r).await["capabilities"]["can_add_members"]["allowed"],
                matches!(role, Role::Owner | Role::Admin)
            );
        }
        for (method, path, input) in [
            (
                "GET",
                format!("/api/v1/orgs/{foreign}/members"),
                Value::Null,
            ),
            (
                "POST",
                format!("/api/v1/orgs/{foreign}/invites"),
                json!({"email":"new@example.invalid","role":"member"}),
            ),
            (
                "PATCH",
                format!("/api/v1/orgs/{foreign}/members/{foreign_member}/role"),
                json!({"role":"guest"}),
            ),
        ] {
            let r = req(&app, method, &path, Some(&token), input).await;
            assert_eq!(r.status(), StatusCode::NOT_FOUND);
            assert_eq!(body(r).await["error"], "organization_unavailable");
        }
    }
    assert_eq!(
        req(
            &app,
            "GET",
            &format!("/api/v1/orgs/{foreign}/members"),
            Some(&foreign_token),
            Value::Null
        )
        .await
        .status(),
        StatusCode::OK
    );
    pools.app.close().await;
}
