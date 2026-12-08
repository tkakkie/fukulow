use crate::{
    AppState,
    auth::{
        ApiError, ApiJson, Role, deactivate_member,
        invites::{CreateInviteRequest, create_invite},
        members::{
            self,
            test_support::{account, body, captured_auth, org},
        },
    },
};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::IntoResponse,
};
use serde_json::json;
use uuid::Uuid;

struct NoSharedChannels;
impl members::MemberListVisibility for NoSharedChannels {
    fn shared_channel_sql() -> String {
        "SELECT 1 WHERE false".into()
    }
}

#[fukulow_test::test]
async fn writes_reauthorize_role_deactivation_and_revision_after_auth_with_positive_controls(
    pool: sqlx::PgPool,
) {
    let org = org(&pool).await;
    account(&pool, org, Role::Owner).await;
    let (_, target, _, _) = account(&pool, org, Role::Member).await;
    let state = AppState::for_test(pool.clone()).await;
    for loss in ["role", "deactivate", "revision"] {
        let (id, member, _, token) = account(&pool, org, Role::Owner).await;
        // Positive control uses the same captured actor and server handler.
        let r = create_invite(
            State(state.clone()),
            captured_auth(org, member, id, &token, Role::Owner),
            ApiJson(CreateInviteRequest {
                email: "new@example.invalid".into(),
                role: Role::Member,
            }),
        )
        .await;
        assert_eq!(r.unwrap().status(), StatusCode::CREATED);
        let invite_auth = captured_auth(org, member, id, &token, Role::Owner);
        let role_auth = captured_auth(org, member, id, &token, Role::Owner);
        let list_auth = captured_auth(org, member, id, &token, Role::Owner);
        if loss == "role" {
            sqlx::query("UPDATE users SET role='guest' WHERE organization_id=$1 AND id=$2")
                .bind(org)
                .bind(member)
                .execute(&pool)
                .await
                .unwrap();
        } else {
            deactivate_member(&state, org, id).await.unwrap();
            if loss == "revision" {
                sqlx::query(
                    "UPDATE users SET deactivated_at=NULL WHERE organization_id=$1 AND id=$2",
                )
                .bind(org)
                .bind(member)
                .execute(&pool)
                .await
                .unwrap();
            }
        }
        let listed = members::list_members::<NoSharedChannels>(State(state.clone()), list_auth)
            .await
            .unwrap_or_else(|error| error.into_response());
        assert_eq!(
            listed.status(),
            if loss == "role" {
                StatusCode::OK
            } else {
                StatusCode::NOT_FOUND
            }
        );
        if loss == "role" {
            assert_eq!(
                body(listed).await,
                json!({"members":[{"id":member,"name":"Test","role":"guest"}]})
            );
        }
        let status = if loss == "role" {
            StatusCode::FORBIDDEN
        } else {
            StatusCode::NOT_FOUND
        };
        let error = create_invite(
            State(state.clone()),
            invite_auth,
            ApiJson(CreateInviteRequest {
                email: "denied@example.invalid".into(),
                role: Role::Member,
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(error.into_response().status(), status);
        let error = members::change_role::<ActorRecheckGuard>(
            State(state.clone()),
            role_auth,
            Ok(Path((org, target))),
            ApiJson(members::ChangeRoleRequest { role: Role::Owner }),
        )
        .await
        .unwrap_err();
        assert_eq!(error.into_response().status(), status);
    }
    let denied: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM invites WHERE organization_id=$1 AND email='denied@example.invalid'",
    )
    .bind(org)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(denied, 0);
}

// This direct-handler test isolates auth reauthorization. HTTP tests exercise
// the production Channel guard supplied by the composition root.
struct ActorRecheckGuard;
impl members::RoleChangeGuard for ActorRecheckGuard {
    async fn check_deactivation(
        &self,
        _: &mut sqlx::PgConnection,
        _: Uuid,
        _: Uuid,
    ) -> Result<(), ApiError> {
        Ok(())
    }

    async fn lock(_: &mut sqlx::PgConnection, _: Uuid, _: Uuid) -> Result<Self, ApiError> {
        Ok(Self)
    }
    async fn check(
        &self,
        _: &mut sqlx::PgConnection,
        _: Uuid,
        _: Uuid,
        _: Role,
    ) -> Result<(), ApiError> {
        panic!("unauthorized actor reached Role-change protection")
    }
}
