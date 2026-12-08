use super::super::{ApiError, ApiJson, Auth, ErrorBody, Role};
use crate::AppState;
use axum::{
    Json,
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

mod operation;
mod queries;

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct CreateInviteRequest {
    pub email: String,
    pub role: Role,
}

#[derive(Serialize, Deserialize, ToSchema)]
pub struct InviteResponse {
    pub id: Uuid,
    pub organization_id: Uuid,
    /// Shown once. Send in a URL fragment; never place in a URL path or query.
    pub token: String,
    pub expires_at: String,
}

#[utoipa::path(post, path="/api/v1/orgs/{org}/invites", request_body=CreateInviteRequest,
    params(("org"=Uuid, Path, description="Organization id")), security(("cookie"=[]),("bearer"=[])),
    responses((status=201, description="Single-use Invite, valid for seven days; token returned once", body=InviteResponse),
    (status=400, description="Invalid input", body=ErrorBody),
    (status=401, description="Account Session ended", body=ErrorBody),
    (status=403, description="forbidden: only Owner/Admin can invite; only Owner can invite Owner", body=ErrorBody),
    (status=404, description="organization_unavailable", body=ErrorBody),
    (status=409, description="invite_limit_reached: the requested Role's Outstanding Invite pool is full", body=ErrorBody),
    (status=413, description="Request too large", body=ErrorBody),
    (status=415, description="Expected application/json", body=ErrorBody),
    (status=500, description="Database or random generation failure", body=ErrorBody)))]
pub async fn create_invite(
    State(state): State<AppState>,
    auth: Auth,
    ApiJson(input): ApiJson<CreateInviteRequest>,
) -> Result<Response, ApiError> {
    let (id, org, token, expires_at) =
        operation::issue(&state, &auth, &input.email, input.role).await?;
    Ok((
        StatusCode::CREATED,
        [(header::CACHE_CONTROL, "no-store")],
        Json(InviteResponse {
            id,
            organization_id: org,
            token,
            expires_at,
        }),
    )
        .into_response())
}
