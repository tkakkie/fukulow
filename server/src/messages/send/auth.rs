use axum::{
    extract::FromRequestParts,
    http::request::Parts,
    response::{IntoResponse, Response},
};

use crate::{
    AppState,
    auth::{ApiErrorDetail, SendAuth},
    messages::MessageError,
};

impl FromRequestParts<AppState> for SendAuth {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Response> {
        Self::resolve(parts, state).await.map_err(|error| {
            if error.2 == Some(ApiErrorDetail::SendPreflightPoolTimedOut) {
                MessageError::SendAdmissionUnavailable.into_response()
            } else {
                error.into_response()
            }
        })
    }
}
