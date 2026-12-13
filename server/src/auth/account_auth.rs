use axum::{extract::FromRequestParts, http::request::Parts};
use uuid::Uuid;

use crate::AppState;

use super::{ApiError, credential::credential_hash};

pub struct AccountAuth {
    pub(super) account_id: Uuid,
    pub(super) token_hash: Vec<u8>,
}
impl AccountAuth {
    pub(crate) async fn active_membership(
        &self,
        pool: &sqlx::PgPool,
        organization: Uuid,
    ) -> Result<(Uuid, i64), ApiError> {
        crate::database::organization_read_only(
            pool,
            organization,
            async |tx: &mut sqlx::PgConnection| {
                sqlx::query_as(
                    "SELECT id, membership_revision FROM users
                 WHERE organization_id=$1 AND account_id=$2 AND deactivated_at IS NULL",
                )
                .bind(organization)
                .bind(self.account_id)
                .fetch_optional(tx)
                .await?
                .ok_or_else(ApiError::organization_unavailable)
            },
        )
        .await
    }
}

impl FromRequestParts<AppState> for AccountAuth {
    type Rejection = ApiError;
    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let token_hash = credential_hash(&parts.headers, state.cookie_secure)?;
        let account_id = sqlx::query_scalar(
            "SELECT account_id FROM account_sessions WHERE token_hash = $1 AND expires_at > now()",
        )
        .bind(&token_hash)
        .fetch_optional(&mut *crate::database::acquire(&state.pool).await?)
        .await?
        .ok_or_else(ApiError::unauthorized)?;
        super::session_tag::record(parts, &token_hash);
        Ok(Self {
            account_id,
            token_hash,
        })
    }
}
