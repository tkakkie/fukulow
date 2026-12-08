use axum::{
    Json,
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::Serialize;
use utoipa::ToSchema;

#[derive(Debug, Serialize, ToSchema)]
pub struct ErrorBody {
    pub error: String,
}

#[derive(Debug)]
pub struct ApiError(
    pub(crate) StatusCode,
    pub(crate) &'static str,
    pub(crate) Option<ApiErrorDetail>,
);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ApiErrorDetail {
    OrganizationUnavailable,
    ChannelNotFound,
    ChannelNameAlreadyExists,
    DmPeerDeactivated,
    DmPeerAccessLapsed,
    LockContention,
    RetryAfter(std::time::Duration),
    LockNotAvailable,
    SendPreflightPoolTimedOut,
}

impl ApiError {
    pub(crate) fn organization_unavailable() -> Self {
        Self(
            StatusCode::NOT_FOUND,
            "organization_unavailable",
            Some(ApiErrorDetail::OrganizationUnavailable),
        )
    }

    pub(crate) fn is_organization_unavailable(&self) -> bool {
        self.2 == Some(ApiErrorDetail::OrganizationUnavailable)
    }

    pub(crate) fn channel_not_found() -> Self {
        Self(
            StatusCode::NOT_FOUND,
            "channel not found",
            Some(ApiErrorDetail::ChannelNotFound),
        )
    }

    pub(crate) fn channel_name_already_exists() -> Self {
        Self(
            StatusCode::CONFLICT,
            "channel name already exists",
            Some(ApiErrorDetail::ChannelNameAlreadyExists),
        )
    }

    pub(crate) fn dm_peer_deactivated() -> Self {
        Self(
            StatusCode::CONFLICT,
            "dm_peer_deactivated",
            Some(ApiErrorDetail::DmPeerDeactivated),
        )
    }

    pub(crate) fn dm_peer_access_lapsed() -> Self {
        Self(
            StatusCode::CONFLICT,
            "dm_peer_access_lapsed",
            Some(ApiErrorDetail::DmPeerAccessLapsed),
        )
    }

    pub(crate) fn forbidden() -> Self {
        Self(StatusCode::FORBIDDEN, "forbidden", None)
    }

    pub(crate) fn member_not_found() -> Self {
        Self(StatusCode::NOT_FOUND, "member_not_found", None)
    }

    pub(crate) fn internal() -> Self {
        Self(StatusCode::INTERNAL_SERVER_ERROR, "internal error", None)
    }

    pub(crate) fn lock_contention() -> Self {
        Self(
            StatusCode::SERVICE_UNAVAILABLE,
            "lock_contention",
            Some(ApiErrorDetail::LockContention),
        )
    }

    // Opt in inside a writer's transaction body, before COMMIT is attempted.
    pub(crate) fn classify_write_contention(self) -> Self {
        match self.2 {
            Some(ApiErrorDetail::LockNotAvailable) => Self::lock_contention(),
            _ => self,
        }
    }

    pub(crate) fn is_lock_contention(&self) -> bool {
        self.2 == Some(ApiErrorDetail::LockContention)
    }

    pub(super) fn unauthorized() -> Self {
        Self(StatusCode::UNAUTHORIZED, "invalid credentials", None)
    }
    pub(crate) fn bad_request() -> Self {
        Self(StatusCode::BAD_REQUEST, "invalid input", None)
    }
    pub(super) fn throttled(retry: std::time::Duration) -> Self {
        Self(
            StatusCode::TOO_MANY_REQUESTS,
            "too many sign-in attempts",
            Some(ApiErrorDetail::RetryAfter(retry)),
        )
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut response = (
            self.0,
            Json(ErrorBody {
                error: self.1.into(),
            }),
        )
            .into_response();
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        if let Some(ApiErrorDetail::RetryAfter(retry)) = self.2 {
            let seconds = retry.as_secs() + u64::from(retry.subsec_nanos() > 0);
            if let Ok(value) = HeaderValue::from_str(&seconds.max(1).to_string()) {
                response.headers_mut().insert(header::RETRY_AFTER, value);
            }
        }
        response
    }
}
impl From<sqlx::Error> for ApiError {
    fn from(error: sqlx::Error) -> Self {
        crate::observability::database_failure(&error);
        let lock_unavailable = error
            .as_database_error()
            .and_then(|error| error.code())
            .as_deref()
            == Some("55P03");
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal error",
            lock_unavailable.then_some(ApiErrorDetail::LockNotAvailable),
        )
    }
}

impl From<crate::database::InternalError> for ApiError {
    fn from(error: crate::database::InternalError) -> Self {
        if let crate::database::InternalError::Db(error) = error {
            return Self::from(error);
        }
        crate::report_internal_failure(&error);
        Self::internal()
    }
}

impl From<tokio::task::JoinError> for ApiError {
    fn from(error: tokio::task::JoinError) -> Self {
        crate::database::InternalError::from(error).into()
    }
}

pub(crate) struct RetryAfterSeconds;

impl utoipa::PartialSchema for RetryAfterSeconds {
    fn schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
        use utoipa::openapi::schema::{KnownFormat, Object, SchemaFormat, Type};

        Object::builder()
            .schema_type(Type::Integer)
            .format(Some(SchemaFormat::KnownFormat(KnownFormat::Int64)))
            .minimum(Some(1.0))
            .build()
            .into()
    }
}

impl ToSchema for RetryAfterSeconds {}
