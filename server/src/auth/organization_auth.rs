use axum::{
    extract::{FromRequestParts, Path},
    http::{StatusCode, request::Parts},
};
use uuid::Uuid;

use crate::AppState;

use super::{
    Action, ApiError, ApiErrorDetail, Identity, Member, Organization, OrganizationCapabilities,
    Role, credential::credential_hash,
};

/// Resolve authority only from the authenticated Account and Organization URL.
#[derive(Clone)]
pub struct Auth {
    pub identity: Identity,
    pub(crate) account_id: Uuid,
    pub(crate) membership_revision: i64,
    pub(super) token_hash: Vec<u8>,
}
impl FromRequestParts<AppState> for Auth {
    type Rejection = ApiError;
    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        Self::resolve(parts, state, AuthPool::General).await
    }
}

pub(super) enum AuthPool {
    General,
    SendPreflight,
}

impl Auth {
    pub(super) async fn resolve(
        parts: &mut Parts,
        state: &AppState,
        pool: AuthPool,
    ) -> Result<Self, ApiError> {
        let token_hash = credential_hash(&parts.headers, state.cookie_secure)?;
        let Path(params) =
            Path::<std::collections::HashMap<String, String>>::from_request_parts(parts, state)
                .await
                .map_err(|_| ApiError::bad_request())?;
        let organization: Uuid = params
            .get("org")
            .ok_or_else(ApiError::bad_request)?
            .parse()
            .map_err(|_| ApiError::bad_request())?;
        let lookup = async |tx: &mut sqlx::PgConnection| {
            sqlx::query_as::<
                _,
                (
                    Uuid,
                    Option<Uuid>,
                    Option<String>,
                    Option<Role>,
                    Option<String>,
                    Option<i64>,
                ),
            >(
                "SELECT s.account_id, u.id, u.name, u.role, o.name, u.membership_revision \
             FROM account_sessions s LEFT JOIN users u ON u.account_id = s.account_id \
             AND u.organization_id = $2 AND u.deactivated_at IS NULL \
             LEFT JOIN organizations o ON o.organization_id = u.organization_id \
             WHERE s.token_hash = $1 AND s.expires_at > now()",
            )
            .bind(&token_hash)
            .bind(organization)
            .fetch_optional(tx)
            .await
        };
        let row = match pool {
            AuthPool::General => {
                crate::database::organization_read_only(&state.pool, organization, lookup).await
            }
            AuthPool::SendPreflight => {
                crate::database::ScopedCheckout::acquire_send_preflight(&state.send_preflight_pool)
                    .await
                    .map_err(|error| match error {
                        sqlx::Error::PoolTimedOut => ApiError(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "internal error",
                            Some(ApiErrorDetail::SendPreflightPoolTimedOut),
                        ),
                        error => error.into(),
                    })?
                    .read_only(organization, lookup)
                    .await
            }
        }?
        .ok_or_else(ApiError::unauthorized)?;
        super::session_tag::record(parts, &token_hash);
        let unavailable = ApiError::organization_unavailable;
        let auth = Self {
            identity: Identity {
                organization: Organization {
                    organization_id: organization,
                    name: row.4.ok_or_else(unavailable)?,
                    capabilities: OrganizationCapabilities::for_member(
                        organization,
                        row.3.ok_or_else(unavailable)?,
                    ),
                },
                member: Member {
                    id: row.1.ok_or_else(unavailable)?,
                    name: row.2.ok_or_else(unavailable)?,
                    role: row.3.ok_or_else(unavailable)?,
                },
            },
            account_id: row.0,
            membership_revision: row.5.ok_or_else(unavailable)?,
            token_hash,
        };
        auth.require(Action::ReadOrganization)?;
        Ok(auth)
    }
}

impl Auth {
    pub(crate) fn session_scope(&self) -> &[u8] {
        &self.token_hash
    }

    pub(crate) fn session_hash(&self) -> Vec<u8> {
        self.token_hash.clone()
    }
}
