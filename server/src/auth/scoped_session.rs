use axum::{extract::FromRequestParts, http::request::Parts};
use sqlx::PgConnection;
use uuid::Uuid;

use super::{ApiError, credential::credential_hash};
use crate::AppState;

/// Parse the credential now and verify it inside the caller's read snapshot.
pub(crate) struct ScopedSession(Vec<u8>);

impl FromRequestParts<AppState> for ScopedSession {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
        credential_hash(&parts.headers, state.cookie_secure).map(Self)
    }
}

impl ScopedSession {
    pub(crate) async fn member<E>(
        &self,
        conn: &mut PgConnection,
        org: Uuid,
    ) -> Result<Option<(Uuid, i64)>, E>
    where
        E: From<sqlx::Error> + From<ApiError>,
    {
        let (member, revision): (Option<Uuid>, Option<i64>) = sqlx::query_as(
            "SELECT u.id, u.membership_revision FROM account_sessions s
             LEFT JOIN users u ON u.organization_id=$1 AND u.account_id=s.account_id
                 AND u.deactivated_at IS NULL
             WHERE s.token_hash=$2 AND s.expires_at > now()",
        )
        .bind(org)
        .bind(&self.0)
        .fetch_optional(conn)
        .await?
        .ok_or_else(ApiError::unauthorized)?;
        Ok(member.zip(revision))
    }
}

#[cfg(test)]
pub(crate) mod test_fixtures {
    use sha2::{Digest, Sha256};
    use sqlx::PgPool;
    use uuid::Uuid;

    pub(crate) async fn expire(pool: &PgPool, token: &str) {
        sqlx::query(
            "UPDATE account_sessions SET expires_at=now()-interval '1 second' WHERE token_hash=$1",
        )
        .bind(Sha256::digest(token).to_vec())
        .execute(pool)
        .await
        .unwrap();
    }

    pub(crate) async fn replace(pool: &PgPool, token: &str) -> String {
        let new = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        sqlx::query(
            "WITH removed AS (DELETE FROM account_sessions WHERE token_hash=$1 RETURNING account_id)
             INSERT INTO account_sessions (token_hash, account_id) SELECT $2, account_id FROM removed",
        )
        .bind(Sha256::digest(token).to_vec())
        .bind(Sha256::digest(&new).to_vec())
        .execute(pool).await.unwrap();
        new
    }
}
