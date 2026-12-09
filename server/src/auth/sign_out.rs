use axum::{
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};

use crate::AppState;

use super::{
    AccountAuth, Action, Actor, ApiError, ErrorBody, Resource, authorization,
    credential::{clear_legacy_cookie, cookie},
};

#[utoipa::path(delete, path = "/api/v1/session", security(("cookie" = []), ("bearer" = [])),
    responses((status = 204, description = "Session revoked and cookie cleared", headers(("Set-Cookie" = String))),
    (status = 401, description = "Missing, invalid, expired, or revoked Account Session credential; current and legacy cookies cleared without revocation", body = ErrorBody, headers(("Set-Cookie" = String))),
    (status = 500, description = "Database or worker failure while resolving or revoking the session", body = ErrorBody)))]
pub async fn sign_out(
    State(state): State<AppState>,
    auth: Result<AccountAuth, ApiError>,
) -> Result<Response, ApiError> {
    let auth = match auth {
        Ok(auth) => auth,
        Err(error) if error.0 == StatusCode::UNAUTHORIZED => {
            let mut response =
                ([(header::SET_COOKIE, cookie(&state, "", 0))], error).into_response();
            clear_legacy_cookie(&state, &mut response);
            return Ok(response);
        }
        Err(error) => return Err(error),
    };
    authorization::require(Actor::Account, Action::Account, Resource::Global)?;
    let pool = state.pool.clone();
    let changes = state.session_changes.clone();
    // Finish revocation + notification even if the HTTP caller disconnects.
    let revocation = async move {
        sqlx::query("DELETE FROM account_sessions WHERE token_hash = $1")
            .bind(&auth.token_hash)
            .execute(&mut *crate::database::acquire(&pool).await?)
            .await?;
        changes.revoked(auth.token_hash);
        Ok::<_, sqlx::Error>(())
    };
    #[cfg(test)]
    let revocation = crate::database::test_inherit_acquisitions(revocation);
    tokio::spawn(revocation).await??;
    let mut response = (
        StatusCode::NO_CONTENT,
        [
            (header::SET_COOKIE, cookie(&state, "", 0)),
            (header::CACHE_CONTROL, "no-store".into()),
        ],
    )
        .into_response();
    clear_legacy_cookie(&state, &mut response);
    Ok(response)
}
