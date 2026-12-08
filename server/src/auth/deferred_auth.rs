use axum::{
    extract::FromRequestParts,
    http::{StatusCode, request::Parts},
};

use crate::AppState;

use super::{AccountAuth, ApiError, ApiErrorDetail, Auth, organization_auth::AuthPool};

/// Authenticate before reading the body, deferring only Organization loss so
/// handlers can give input validation precedence over that authorization denial.
pub struct DeferredOrganizationAuth(pub(crate) Option<Auth>);

/// The send route uses the same deferred Organization check on its own pool.
pub struct SendAuth(pub(crate) Option<Auth>);

impl SendAuth {
    pub(crate) async fn resolve(parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
        DeferredOrganizationAuth::from_auth_result(
            Auth::resolve(parts, state, AuthPool::SendPreflight).await,
        )
        .map(|DeferredOrganizationAuth(auth)| Self(auth))
    }
}

impl FromRequestParts<AppState> for DeferredOrganizationAuth {
    type Rejection = ApiError;
    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        Self::from_auth_result(Auth::from_request_parts(parts, state).await)
    }
}

impl DeferredOrganizationAuth {
    pub(super) fn from_auth_result(result: Result<Auth, ApiError>) -> Result<Self, ApiError> {
        match result {
            Ok(auth) => Ok(Self(Some(auth))),
            Err(error) if error.2 == Some(ApiErrorDetail::OrganizationUnavailable) => {
                Ok(Self(None))
            }
            Err(error) => Err(error),
        }
    }
}

// Verify the Account Session even when the Organization path cannot be decoded.
pub struct SessionFirstOrganizationAuth(pub(crate) Option<Auth>);

impl FromRequestParts<AppState> for SessionFirstOrganizationAuth {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let auth = DeferredOrganizationAuth::from_request_parts(parts, state).await;
        if matches!(&auth, Err(error) if error.0 == StatusCode::BAD_REQUEST) {
            AccountAuth::from_request_parts(parts, state).await?;
        }
        auth.map(|DeferredOrganizationAuth(auth)| Self(auth))
    }
}
