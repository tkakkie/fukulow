use super::super::{
    AccountAuth, Action, Actor, ApiError, ApiJson, COOKIE, ErrorBody, FromRequestParts, Identity,
    Member, Organization, OrganizationCapabilities, Parts, Resource, SECURE_COOKIE, authorization,
};
use crate::AppState;
use axum::{
    Json,
    extract::{Path, State},
    http::header,
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use utoipa::ToSchema;
use uuid::Uuid;

mod operation;
mod queries;

pub(super) use operation::invalid_invite;

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct AcceptInviteRequest {
    pub token: String,
    pub email: String,
    #[schema(min_length = 1, max_length = 200)]
    pub name: String,
    /// Required only for a new Account. Existing Accounts must sign in instead.
    #[schema(min_length=12, max_length=1024, format=Password)]
    pub password: Option<String>,
}

// Invalid credentials must never silently downgrade an acceptance to anonymous signup.
pub struct InviteAuth(pub(super) Option<AccountAuth>);
impl FromRequestParts<AppState> for InviteAuth {
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
        if parts.headers.contains_key(header::AUTHORIZATION)
            || parts.headers.get_all(header::COOKIE).iter().any(|v| {
                v.to_str().map_or(true, |v| {
                    v.split(';').any(|pair| {
                        pair.trim()
                            .split_once('=')
                            .is_some_and(|(name, _)| name == COOKIE || name == SECURE_COOKIE)
                    })
                })
            })
        {
            Ok(Self(Some(
                AccountAuth::from_request_parts(parts, state).await?,
            )))
        } else {
            Ok(Self(None))
        }
    }
}

#[utoipa::path(post, path="/api/v1/orgs/{org}/invites/accept", request_body=AcceptInviteRequest,
    params(("org"=Uuid, Path, description="Invited Organization id")), security(),
    responses((status=200, description="Invite consumed; Member added or reactivated. Existing Account must be signed in and match Invite email. New Account must sign in afterward", body=Identity),
    (status=400, description="Invalid input or password supplied while signed in", body=ErrorBody),
    (status=401, description="Invalid supplied Account Session", body=ErrorBody),
    (status=403, description="invite_account_mismatch: signed-in Account does not match the invited Account; invite_issuer_unauthorized: issuer is inactive or their current Role cannot issue this Invite", body=ErrorBody),
    (status=404, description="invite_unavailable: unknown, expired, used, revoked, foreign Organization or wrong email", body=ErrorBody),
    (status=409, description="invite_sign_in_required for an existing Account; member_already_active for an active Member", body=ErrorBody),
    (status=413, description="Request too large", body=ErrorBody),
    (status=415, description="Expected application/json", body=ErrorBody),
    (status=500, description="Database or password hashing failure", body=ErrorBody),
    (status=503, description="Argon2 queue is full or the one second admission wait expired; password admission unavailable; Invite is not consumed", body=ErrorBody)))]
pub async fn accept_invite(
    State(state): State<AppState>,
    InviteAuth(account): InviteAuth,
    path: Result<Path<Uuid>, axum::extract::rejection::PathRejection>,
    ApiJson(input): ApiJson<AcceptInviteRequest>,
) -> Result<Response, ApiError> {
    authorization::require(
        if account.is_some() {
            Actor::Account
        } else {
            Actor::Anonymous
        },
        Action::Public,
        Resource::Global,
    )?;
    let Path(org) = path.map_err(|_| ApiError::bad_request())?;
    let (id, name, role, organization_name) = operation::accept(
        state,
        org,
        account,
        &input.token,
        &input.email,
        &input.name,
        input.password,
    )
    .await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(Identity {
            organization: Organization {
                organization_id: org,
                name: organization_name,
                capabilities: OrganizationCapabilities::for_member(org, role),
            },
            member: Member { id, name, role },
        }),
    )
        .into_response())
}
