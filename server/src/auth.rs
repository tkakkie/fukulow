use axum::{
    Json,
    extract::{ConnectInfo, FromRequest, FromRequestParts, Path, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header, request::Parts},
    response::{IntoResponse, Response},
};
use rand::{TryRng, rngs::SysRng};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::AppState;

pub mod authorization;
pub mod history;
pub use authorization::{Action, Actor, Capability, OrganizationCapabilities, Resource, authorize};
#[cfg(test)]
mod admission_tests;
mod cleanup;
#[cfg(test)]
mod credential_tests;
#[cfg(test)]
mod internal_error_tests;
pub mod invites;
pub mod members;
mod password;
pub mod security;
#[cfg(test)]
mod text_input_tests;
use password::{PasswordWorkers, check_password, hash_password};
mod session;
pub(crate) use session::report_session_check_failure;
mod throttle;
pub use cleanup::SessionCleanup;
pub use session::{SessionChanges, SubscriptionRecheck, SubscriptionScope};
pub use throttle::{AccountSecurityThrottle, SignInThrottle};

static PASSWORD_WORKERS: PasswordWorkers = PasswordWorkers::new();

const COOKIE: &str = "fukulow_session";
const SECURE_COOKIE: &str = "__Host-fukulow_session";
const SESSION_SECONDS: u32 = 30 * 24 * 60 * 60;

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

    fn unauthorized() -> Self {
        Self(StatusCode::UNAUTHORIZED, "invalid credentials", None)
    }
    pub(crate) fn bad_request() -> Self {
        Self(StatusCode::BAD_REQUEST, "invalid input", None)
    }
    fn throttled(retry: std::time::Duration) -> Self {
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
        Self(StatusCode::INTERNAL_SERVER_ERROR, "internal error", None)
    }
}

impl From<tokio::task::JoinError> for ApiError {
    fn from(error: tokio::task::JoinError) -> Self {
        crate::database::InternalError::from(error).into()
    }
}

// Keep extractor failures in the same JSON contract as handler errors.
pub struct ApiJson<T>(pub T);

impl<S, T> FromRequest<S> for ApiJson<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = ApiError;

    async fn from_request(request: Request, state: &S) -> Result<Self, Self::Rejection> {
        Json::<T>::from_request(request, state)
            .await
            .map(|Json(value)| Self(value))
            .map_err(|rejection| match rejection.status() {
                StatusCode::PAYLOAD_TOO_LARGE => ApiError(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "request body too large",
                    None,
                ),
                StatusCode::UNSUPPORTED_MEDIA_TYPE => ApiError(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "expected application/json",
                    None,
                ),
                _ => ApiError::bad_request(),
            })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "text", rename_all = "lowercase")]
pub enum Role {
    Owner,
    Admin,
    Member,
    Guest,
}

pub(crate) const ALL_ROLES: [Role; 4] = [Role::Owner, Role::Admin, Role::Member, Role::Guest];

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct Organization {
    pub organization_id: Uuid,
    pub name: String,
    pub capabilities: OrganizationCapabilities,
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct Member {
    pub id: Uuid,
    pub name: String,
    pub role: Role,
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct Identity {
    pub organization: Organization,
    pub member: Member,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct Account {
    pub id: Uuid,
    pub email: String,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct AccountIdentity {
    pub account: Account,
    pub organizations: Vec<Organization>,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct SetupRequest {
    /// Must match the server's required FUKULOW_SETUP_TOKEN.
    // Preserve generic 401 responses for absent/null tokens after body extraction.
    #[schema(format = Password, required = true, nullable = false)]
    pub setup_token: Option<String>,
    #[schema(min_length = 1, max_length = 200)]
    pub organization_name: String,
    #[schema(min_length = 1, max_length = 200)]
    pub name: String,
    #[schema(max_length = 254)]
    pub email: String,
    /// At least 12 characters, at most 1024 UTF-8 bytes.
    #[schema(min_length = 12, max_length = 1024, format = Password)]
    pub password: String,
}

#[derive(Serialize, ToSchema)]
pub struct SetupStatus {
    pub setup_required: bool,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct SignInRequest {
    pub email: String,
    #[schema(max_length = 1024, format = Password)]
    pub password: String,
}

#[derive(Serialize, Deserialize, ToSchema)]
pub struct SessionResponse {
    pub identity: AccountIdentity,
    pub expires_in: u32,
}

#[derive(Serialize, Deserialize, ToSchema)]
pub struct NativeSessionResponse {
    pub identity: AccountIdentity,
    /// Opaque bearer credential. Store securely; returned only on native sign-in.
    pub token: String,
    pub expires_in: u32,
}

impl IntoResponse for NativeSessionResponse {
    fn into_response(self) -> Response {
        ([(header::CACHE_CONTROL, "no-store")], Json(self)).into_response()
    }
}

// PostgreSQL text cannot represent NUL. Check raw input before normalization or DB work.
pub(crate) fn validate_text(value: &str) -> Result<(), ApiError> {
    if value.contains('\0') {
        return Err(ApiError::bad_request());
    }
    Ok(())
}

fn email(value: &str) -> Result<String, ApiError> {
    validate_text(value)?;
    let value = value.trim().to_lowercase();
    let Some((local, domain)) = value.split_once('@') else {
        return Err(ApiError::bad_request());
    };
    if value.len() > 254
        || local.is_empty()
        || domain.is_empty()
        || domain.contains('@')
        || value.chars().any(char::is_whitespace)
    {
        return Err(ApiError::bad_request());
    }
    Ok(value)
}

// Global bootstrap is a tenant-scope exception: RLS hides other Organizations,
// so a SECURITY DEFINER function exposes only whether any exists (#314).
async fn organization_exists(connection: &mut sqlx::PgConnection) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT NOT fukulow_setup_required()")
        .fetch_one(connection)
        .await
}

/// Report whether the first organization still needs to be created.
/// Accessible without authentication or a setup token; reveals only setup_required.
#[utoipa::path(get, path = "/api/v1/setup", security(),
    responses((status = 200, description = "Whether the first Organization still needs to be created", body = SetupStatus,
        headers(("Cache-Control" = String, description = "no-store"))),
    (status = 500, description = "Database failure while checking whether an Organization exists", body = ErrorBody)))]
pub async fn setup_status(State(state): State<AppState>) -> Result<Response, ApiError> {
    authorization::require(Actor::Anonymous, Action::Public, Resource::Global)?;
    let setup_required =
        !organization_exists(&mut *crate::database::acquire(&state.pool).await?).await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(SetupStatus { setup_required }),
    )
        .into_response())
}

/// Create the first organization and Owner.
///
/// Body extraction precedes setup-token verification: malformed JSON or invalid field
/// types return 400, oversized bodies return 413, and unsupported content types return
/// 415 even when the setup token is missing or invalid. After extraction, the token is
/// checked before semantic input validation, password hashing, or database access.
#[utoipa::path(post, path = "/api/v1/setup", request_body = SetupRequest,
    responses((status = 201, description = "Created the first Organization and Owner; returns their identity", body = Identity),
    (status = 400, description = "Invalid JSON, fields, or input; body extraction precedes setup-token verification", body = ErrorBody),
    (status = 401, description = "Missing or invalid setup token after successful body extraction", body = ErrorBody),
    (status = 409, description = "Setup already completed", body = ErrorBody),
    (status = 413, description = "Request body too large", body = ErrorBody),
    (status = 415, description = "Expected application/json", body = ErrorBody),
    (status = 500, description = "Database or password hashing failure while creating the first Organization and Owner", body = ErrorBody),
    (status = 503, description = "Argon2 queue is full or the one second admission wait expired; password admission unavailable; no setup writes", body = ErrorBody)))]
pub async fn setup(
    State(state): State<AppState>,
    ApiJson(input): ApiJson<SetupRequest>,
) -> Result<Response, ApiError> {
    setup_with_workers(state, input, &PASSWORD_WORKERS).await
}

async fn setup_with_workers(
    state: AppState,
    input: SetupRequest,
    workers: &'static PasswordWorkers,
) -> Result<Response, ApiError> {
    setup_with_hash(state, input, |password| hash_password(password, workers)).await
}

async fn setup_with_hash<Hash: std::future::Future<Output = Result<String, ApiError>>>(
    state: AppState,
    input: SetupRequest,
    hash_password: impl FnOnce(String) -> Hash,
) -> Result<Response, ApiError> {
    authorization::require(Actor::Anonymous, Action::Public, Resource::Global)?;
    let supplied = input
        .setup_token
        .as_deref()
        .ok_or_else(ApiError::unauthorized)?;
    // Compare fixed-size digests so equality never exits on token length or prefix.
    if !bool::from(
        Sha256::digest(state.setup_token.as_bytes()).ct_eq(&Sha256::digest(supplied.as_bytes())),
    ) {
        return Err(ApiError::unauthorized());
    }
    let email = email(&input.email)?;
    validate_text(&input.organization_name)?;
    validate_text(&input.name)?;
    let organization_name = input.organization_name.trim();
    let name = input.name.trim();
    if organization_name.is_empty()
        || organization_name.chars().count() > 200
        || name.is_empty()
        || name.chars().count() > 200
        || input.password.chars().count() < 12
        || input.password.len() > 1024
    {
        return Err(ApiError::bad_request());
    }
    // Global bootstrap fast path: completed setup never consumes password workers
    // or takes the setup lock. The transactional check below still closes the race.
    if organization_exists(&mut *crate::database::acquire(&state.pool).await?).await? {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "setup already completed",
            None,
        ));
    }
    let password_hash = hash_password(input.password).await?;
    let organization_id = Uuid::new_v4();
    let id = crate::database::organization(&state.pool, organization_id, async |tx: &mut sqlx::PgConnection| {
        // Global bootstrap is a tenant-scope exception. The table lock also
        // serializes setup across processes and concurrent first requests.
        sqlx::query("LOCK TABLE organizations IN EXCLUSIVE MODE")
            .execute(&mut *tx)
            .await?;
        if organization_exists(&mut *tx).await? {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "setup already completed",
                None,
            ));
        }
        let id = Uuid::new_v4();
        sqlx::query("INSERT INTO organizations (organization_id, name) VALUES ($1, $2)")
            .bind(organization_id)
            .bind(organization_name)
            .execute(&mut *tx)
            .await?;
        let account_id = Uuid::new_v4();
        sqlx::query("INSERT INTO accounts (id, email, password_hash) VALUES ($1, $2, $3)")
            .bind(account_id)
            .bind(&email)
            .bind(password_hash)
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO users (organization_id, id, account_id, name, role) VALUES ($1, $2, $3, $4, 'owner')")
            .bind(organization_id).bind(id).bind(account_id).bind(name).execute(&mut *tx).await?;
        Ok::<_, ApiError>(id)
    }).await?;
    Ok((
        StatusCode::CREATED,
        [(header::CACHE_CONTROL, "no-store")],
        Json(Identity {
            organization: Organization {
                organization_id,
                name: organization_name.into(),
                capabilities: OrganizationCapabilities::for_member(organization_id, Role::Owner),
            },
            member: Member {
                id,
                name: name.into(),
                role: Role::Owner,
            },
        }),
    )
        .into_response())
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

#[utoipa::path(post, path = "/api/v1/session", request_body = SignInRequest,
    responses((status = 200, description = "Signed in for the web; returns only identity and expiry and sets the session cookie", body = SessionResponse, headers(("Set-Cookie" = String, description = "__Host-fukulow_session; Secure; HttpOnly; SameSite=Strict; Path=/; no Domain. Local HTTP uses fukulow_session. Legacy cookie expired on HTTPS"))),
    (status = 400, description = "Invalid sign-in JSON, fields, email or password length", body = ErrorBody),
    (status = 401, description = "Email or password does not match an Account", body = ErrorBody),
    (status = 413, description = "Request body too large", body = ErrorBody),
    (status = 415, description = "Expected application/json", body = ErrorBody),
    (status = 429, description = "Too many failed or in-flight sign-in attempts", body = ErrorBody,
        headers(("Retry-After" = inline(RetryAfterSeconds), description = "Seconds until retry; at least 1"))),
    (status = 500, description = "Database, password verification, or credential generation failure while signing in", body = ErrorBody),
    (status = 503, description = "Argon2 queue is full or the one second admission wait expired; password admission unavailable; no Account Session created", body = ErrorBody)))]
pub async fn sign_in(
    State(state): State<AppState>,
    peer: ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    ApiJson(input): ApiJson<SignInRequest>,
) -> Result<Response, ApiError> {
    web_sign_in_with_entropy(state, peer, headers, input, &PASSWORD_WORKERS, fill_random).await
}

async fn web_sign_in_with_entropy(
    state: AppState,
    peer: ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    input: SignInRequest,
    workers: &'static PasswordWorkers,
    entropy: impl FnOnce(&mut [u8]) -> Result<(), ApiError>,
) -> Result<Response, ApiError> {
    let session =
        sign_in_with_entropy(state.clone(), peer, headers, input, workers, entropy).await?;
    let mut response = (
        [
            (
                header::SET_COOKIE,
                cookie(&state, &session.token, SESSION_SECONDS),
            ),
            (header::CACHE_CONTROL, "no-store".into()),
        ],
        Json(SessionResponse {
            identity: session.identity,
            expires_in: session.expires_in,
        }),
    )
        .into_response();
    clear_legacy_cookie(&state, &mut response);
    Ok(response)
}

#[utoipa::path(post, path = "/api/v1/native/session", request_body = SignInRequest,
    responses((status = 200, description = "Signed in for a native client; returns identity, bearer token and expiry without setting cookies", body = NativeSessionResponse),
    (status = 400, description = "Invalid sign-in JSON, fields, email or password length", body = ErrorBody),
    (status = 401, description = "Email or password does not match an Account", body = ErrorBody),
    (status = 413, description = "Request body too large", body = ErrorBody),
    (status = 415, description = "Expected application/json", body = ErrorBody),
    (status = 429, description = "Too many failed or in-flight sign-in attempts; budget shared with web sign-in", body = ErrorBody,
        headers(("Retry-After" = inline(RetryAfterSeconds), description = "Seconds until retry; at least 1"))),
    (status = 500, description = "Database, password verification, or credential generation failure while signing in", body = ErrorBody),
    (status = 503, description = "Argon2 queue is full or the one second admission wait expired; password admission unavailable; no Account Session created", body = ErrorBody)))]
pub async fn native_sign_in(
    State(state): State<AppState>,
    peer: ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    ApiJson(input): ApiJson<SignInRequest>,
) -> Result<Response, ApiError> {
    sign_in_with_workers(state, peer, headers, input, &PASSWORD_WORKERS)
        .await
        .map(IntoResponse::into_response)
}

async fn sign_in_with_workers(
    state: AppState,
    peer: ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    input: SignInRequest,
    workers: &'static PasswordWorkers,
) -> Result<NativeSessionResponse, ApiError> {
    sign_in_with_entropy(state, peer, headers, input, workers, fill_random).await
}

async fn sign_in_with_entropy(
    state: AppState,
    peer: ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    input: SignInRequest,
    workers: &'static PasswordWorkers,
    entropy: impl FnOnce(&mut [u8]) -> Result<(), ApiError>,
) -> Result<NativeSessionResponse, ApiError> {
    authorization::require(Actor::Anonymous, Action::Public, Resource::Global)?;
    let email = email(&input.email)?;
    if input.password.is_empty() || input.password.len() > 1024 {
        return Err(ApiError::bad_request());
    }
    let ip = state.sign_in_throttle.client_ip(peer, &headers);
    let mut attempt = state
        .sign_in_throttle
        .begin(ip)
        .map_err(ApiError::throttled)?;
    attempt
        .account(email.clone())
        .map_err(ApiError::throttled)?;
    // Admission covers lookup too, so overload does not turn into a DB flood.
    let permit = workers.acquire().await?;
    let (user_id, token) = {
        let mut checkout = crate::database::acquire(&state.pool).await?;
        let mut tx = sqlx::Connection::begin(&mut *checkout).await?;
        let stored = sqlx::query_as::<_, (Uuid, String)>(
            "SELECT id, password_hash FROM accounts WHERE email = $1 FOR UPDATE",
        )
        .bind(email)
        .fetch_optional(&mut *tx)
        .await?;
        let (user_id, password_hash) = stored.unzip();
        if !check_password(input.password, password_hash, attempt, permit).await? {
            return Err(ApiError::unauthorized());
        }
        let user_id = user_id.ok_or_else(ApiError::unauthorized)?;
        let mut random = [0u8; 32];
        entropy(&mut random)?;
        let secret: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        let token = secret;
        let token_hash = Sha256::digest(token.as_bytes()).to_vec();
        sqlx::query("INSERT INTO account_sessions (token_hash, account_id) VALUES ($1, $2)")
            .bind(&token_hash)
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        (user_id, token)
    };
    let identity = account_identity(&state.pool, user_id).await?;
    state.session_cleanup.trigger(&state.pool);
    Ok(NativeSessionResponse {
        identity,
        token,
        expires_in: SESSION_SECONDS,
    })
}

fn fill_random(bytes: &mut [u8]) -> Result<(), ApiError> {
    SysRng
        .try_fill_bytes(bytes)
        .map_err(|_| ApiError(StatusCode::INTERNAL_SERVER_ERROR, "internal error", None))
}

fn cookie(state: &AppState, token: &str, seconds: u32) -> String {
    format!(
        "{}={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={seconds}{}",
        cookie_name(state.cookie_secure),
        if state.cookie_secure { "; Secure" } else { "" }
    )
}

fn cookie_name(secure: bool) -> &'static str {
    if secure { SECURE_COOKIE } else { COOKIE }
}

fn clear_legacy_cookie(state: &AppState, response: &mut Response) {
    if state.cookie_secure {
        response.headers_mut().append(
            header::SET_COOKIE,
            HeaderValue::from_static(
                "fukulow_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0; Secure",
            ),
        );
    }
}

async fn account_identity(
    pool: &sqlx::PgPool,
    account_id: Uuid,
) -> Result<AccountIdentity, ApiError> {
    crate::database::account_read_only(pool, account_id, async |tx: &mut sqlx::PgConnection| {
        let email = sqlx::query_scalar("SELECT email FROM accounts WHERE id = $1")
            .bind(account_id)
            .fetch_one(&mut *tx)
            .await?;
        let organizations = sqlx::query_as::<_, (Uuid, String, Role)>(
            "SELECT o.organization_id, o.name, u.role FROM organizations o JOIN users u USING (organization_id) WHERE u.account_id = $1 AND u.deactivated_at IS NULL ORDER BY o.organization_id"
        ).bind(account_id).fetch_all(&mut *tx).await?.into_iter().map(|(organization_id,name,role)|Organization{organization_id,name,capabilities: OrganizationCapabilities::for_member(organization_id,role)}).collect();
        Ok(AccountIdentity {
            account: Account {
                id: account_id,
                email,
            },
            organizations,
        })
    }).await
}

pub struct AccountAuth {
    account_id: Uuid,
    token_hash: Vec<u8>,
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
        Ok(Self {
            account_id,
            token_hash,
        })
    }
}

/// Resolve authority only from the authenticated Account and Organization URL.
#[derive(Clone)]
pub struct Auth {
    pub identity: Identity,
    pub(crate) account_id: Uuid,
    pub(crate) membership_revision: i64,
    token_hash: Vec<u8>,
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

enum AuthPool {
    General,
    SendPreflight,
}

impl Auth {
    async fn resolve(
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
    fn from_auth_result(result: Result<Auth, ApiError>) -> Result<Self, ApiError> {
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

// Owned here so Channel authorization can compose one query without owning Member SQL.
// $1 is always the Organization. Reads never take Member row locks.
pub(crate) const ACTIVE_MEMBERS_SQL: &str = "SELECT id, membership_revision, role FROM users WHERE organization_id = $1 AND deactivated_at IS NULL";

pub(crate) fn current_member_sql(lock: bool) -> String {
    let locking = if lock { " FOR SHARE" } else { "" };
    format!("{ACTIVE_MEMBERS_SQL} AND id = $2 AND membership_revision = $3{locking}")
}

pub(crate) fn candidate_members_sql() -> String {
    format!("{ACTIVE_MEMBERS_SQL} AND id = ANY($3)")
}

// A correlated fan-out candidate keeps the Organization/Member index bound
// inside the LATERAL read, before RLS and revision filtering.
pub(crate) fn candidate_member_sql(id: &str, revision: &str) -> String {
    format!("{ACTIVE_MEMBERS_SQL} AND id = {id} AND membership_revision = {revision}")
}

/// Internal fixture/maintenance helper taking an Account id; HTTP administration uses
/// members::deactivate with actor authorization and Channel manager protection.
pub async fn deactivate_member(
    state: &AppState,
    organization: Uuid,
    account: Uuid,
) -> Result<(), crate::database::InternalError> {
    let state = state.clone();
    tokio::spawn(async move {
        let revision = crate::database::organization(&state.pool, organization, async |tx: &mut sqlx::PgConnection| {
            sqlx::query("SELECT organization_id FROM organizations WHERE organization_id=$1 FOR NO KEY UPDATE")
                .bind(organization).fetch_optional(&mut *tx).await?;
            let revision: Option<(Uuid, i64)> = sqlx::query_as("UPDATE users SET deactivated_at = clock_timestamp() WHERE organization_id = $1 AND account_id = $2 AND deactivated_at IS NULL RETURNING id, membership_revision")
                .bind(organization).bind(account).fetch_optional(&mut *tx).await?;
            Ok::<_, sqlx::Error>(revision)
        }).await?;
        if let Some((member, revision)) = revision {
            state.session_changes.membership_revoked(organization,account,revision);
            state.session_changes.recheck_subscriptions(&state.pool, SubscriptionScope::Member(organization, member)).await;
        }
        Ok(())
    }).await.map_err(crate::database::InternalError::from)?
}

// Cross-module trigger tests mutate Membership through its owning module.
#[cfg(test)]
pub(crate) async fn set_member_active_for_test(
    pool: &sqlx::PgPool,
    organization: Uuid,
    member: Uuid,
    active: bool,
) {
    sqlx::query("UPDATE users SET deactivated_at=CASE WHEN $3 THEN NULL ELSE now() END WHERE organization_id=$1 AND id=$2")
        .bind(organization).bind(member).bind(active).execute(pool).await.unwrap();
}

fn credential_hash(headers: &HeaderMap, secure: bool) -> Result<Vec<u8>, ApiError> {
    let token = credential(headers, secure)?;
    if !(64..=128).contains(&token.len()) || !token.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err(ApiError::unauthorized());
    }
    Ok(Sha256::digest(token.as_bytes()).to_vec())
}

fn credential(headers: &HeaderMap, secure: bool) -> Result<&str, ApiError> {
    // An explicit Authorization header always wins; never silently fall back to a cookie.
    if headers.contains_key(header::AUTHORIZATION) {
        let mut values = headers.get_all(header::AUTHORIZATION).iter();
        let value = values
            .next()
            .ok_or_else(ApiError::unauthorized)?
            .to_str()
            .map_err(|_| ApiError::unauthorized())?;
        if values.next().is_some() {
            return Err(ApiError::unauthorized());
        }
        let (scheme, token) = value.split_once(' ').ok_or_else(ApiError::unauthorized)?;
        if !scheme.eq_ignore_ascii_case("bearer") {
            return Err(ApiError::unauthorized());
        }
        return Ok(token);
    }
    let mut token = None;
    for value in headers.get_all(header::COOKIE) {
        for cookie in value
            .to_str()
            .map_err(|_| ApiError::unauthorized())?
            .split(';')
        {
            if let Some((name, value)) = cookie.trim().split_once('=')
                && name == cookie_name(secure)
            {
                if token.is_some() {
                    return Err(ApiError::unauthorized());
                }
                token = Some(value);
            }
        }
    }
    token.ok_or_else(ApiError::unauthorized)
}

#[utoipa::path(get, path = "/api/v1/me", security(("cookie" = []), ("bearer" = [])),
    responses((status = 200, description = "Current Account and active Organizations", body = AccountIdentity),
    (status = 401, description = "Missing, invalid, expired, or revoked Account Session credential", body = ErrorBody),
    (status = 500, description = "Database failure while resolving the session identity", body = ErrorBody)))]
pub async fn me(State(state): State<AppState>, auth: AccountAuth) -> Result<Response, ApiError> {
    authorization::require(Actor::Account, Action::Account, Resource::Global)?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(account_identity(&state.pool, auth.account_id).await?),
    )
        .into_response())
}

#[utoipa::path(get, path = "/api/v1/orgs/{org}/me", params(("org" = Uuid, Path, description = "Organization id")), security(("cookie" = []), ("bearer" = [])),
 responses((status=200, description="Active Member in this Organization",body=Identity),
 (status=400,description="Malformed Organization id",body=ErrorBody),
 (status=401,description="Account Session ended",body=ErrorBody),
 (status=404,description="Non-Member, unknown Organization or deactivated Member: organization_unavailable",body=ErrorBody),
 (status=500,description="Database failure",body=ErrorBody)))]
pub async fn organization_me(auth: Auth) -> Result<Response, ApiError> {
    auth.require(Action::ReadOrganization)?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(auth.identity)).into_response())
}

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

impl Auth {
    pub(crate) fn session_scope(&self) -> &[u8] {
        &self.token_hash
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use serde_json::json;
    use tower::ServiceExt;

    #[test]
    fn deferred_organization_auth_rejects_other_errors_unchanged() {
        let deferred =
            DeferredOrganizationAuth::from_auth_result(Err(ApiError::organization_unavailable()))
                .unwrap();
        assert!(deferred.0.is_none());
        for (status, code) in [
            (StatusCode::NOT_FOUND, "scoped_session_unavailable"),
            (StatusCode::UNAUTHORIZED, "organization_unavailable"),
            (StatusCode::INTERNAL_SERVER_ERROR, "internal server error"),
        ] {
            let retry = Some(ApiErrorDetail::RetryAfter(std::time::Duration::from_secs(
                3,
            )));
            let Err(error) =
                DeferredOrganizationAuth::from_auth_result(Err(ApiError(status, code, retry)))
            else {
                panic!("unexpected auth deferral: {status} {code}");
            };
            assert_eq!(error.0, status);
            assert_eq!(error.1, code);
            assert_eq!(error.2, retry);
        }
    }

    #[test]
    fn typed_auth_error_matches_ignore_error_text() {
        let mut typed = ApiError::organization_unavailable();
        typed.1 = "renamed";
        assert!(
            DeferredOrganizationAuth::from_auth_result(Err(typed)).is_ok_and(|d| d.0.is_none())
        );
        let untyped = ApiError(StatusCode::NOT_FOUND, "organization_unavailable", None);
        assert!(DeferredOrganizationAuth::from_auth_result(Err(untyped)).is_err());

        let mut typed = ApiError::lock_contention();
        typed.1 = "renamed";
        assert!(typed.is_lock_contention());
        assert!(
            !ApiError(StatusCode::SERVICE_UNAVAILABLE, "lock_contention", None)
                .is_lock_contention()
        );
    }

    // The real app uses the process-global PASSWORD_WORKERS. These saturation tests
    // need an isolated semaphore so holding every permit cannot stall parallel tests.
    // This router uses the same handlers and extractors as crate::app, passing only
    // those password workers explicitly, and matches its JSON body limit. Other routes and
    // the static fallback do not participate in setup or sign-in requests.
    pub(super) fn app_with_workers(
        state: AppState,
        workers: &'static PasswordWorkers,
    ) -> axum::Router {
        app_with_workers_and_entropy(state, workers, fill_random)
    }

    pub(super) fn app_with_workers_and_entropy(
        state: AppState,
        workers: &'static PasswordWorkers,
        entropy: impl Fn(&mut [u8]) -> Result<(), ApiError> + Clone + Send + Sync + 'static,
    ) -> axum::Router {
        let web_entropy = entropy.clone();
        axum::Router::new()
            .route(
                "/api/v1/setup",
                axum::routing::post(move |State(state), ApiJson(input)| {
                    setup_with_workers(state, input, workers)
                }),
            )
            .route(
                "/api/v1/session",
                axum::routing::post(move |State(state), peer, headers, ApiJson(input)| {
                    let entropy = web_entropy.clone();
                    async move {
                        web_sign_in_with_entropy(state, peer, headers, input, workers, entropy)
                            .await
                    }
                }),
            )
            .route(
                "/api/v1/native/session",
                axum::routing::post(move |State(state), peer, headers, ApiJson(input)| {
                    let entropy = entropy.clone();
                    async move {
                        sign_in_with_entropy(state, peer, headers, input, workers, entropy)
                            .await
                            .map(IntoResponse::into_response)
                    }
                }),
            )
            .layer(axum::extract::DefaultBodyLimit::max(16 * 1024))
            .with_state(state)
    }

    #[fukulow_test::test]
    async fn setup_salt_entropy_failure_returns_500_without_writes_or_fallback(pool: sqlx::PgPool) {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };

        for partial in [false, true] {
            let calls = Arc::new(AtomicUsize::new(0));
            let observed = calls.clone();
            let app = axum::Router::new()
                .route(
                    "/api/v1/setup",
                    axum::routing::post(move |State(state), ApiJson(input)| {
                        let observed = observed.clone();
                        setup_with_hash(state, input, move |password| {
                            password::hash_password_with_entropy(
                                password,
                                &PASSWORD_WORKERS,
                                move |bytes| {
                                    observed.fetch_add(1, Ordering::SeqCst);
                                    assert_eq!(bytes.len(), 16);
                                    if partial {
                                        bytes[..8].fill(0xab);
                                    }
                                    Err(ApiError(
                                        StatusCode::INTERNAL_SERVER_ERROR,
                                        "internal error",
                                        None,
                                    ))
                                },
                            )
                        })
                    }),
                )
                .with_state(AppState::for_test(pool.clone()).await);
            let request = Request::post("/api/v1/setup")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    json!({
                        "setup_token": "setup-token-test-only",
                        "organization_name": "Entropy test", "name": "Owner",
                        "email": "owner@example.com", "password": "correct horse battery staple"
                    })
                    .to_string(),
                ))
                .unwrap();
            let response = app.oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
            assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            assert!(!response.headers().contains_key(header::SET_COOKIE));
            let body = to_bytes(response.into_body(), 1024).await.unwrap();
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
                json!({"error": "internal error"})
            );
            let counts: (i64, i64, i64) = sqlx::query_as(
                "SELECT (SELECT count(*) FROM organizations), (SELECT count(*) FROM users), (SELECT count(*) FROM account_sessions)",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(counts, (0, 0, 0));
            assert_eq!(calls.load(Ordering::SeqCst), 1);
        }
        // Entropy failure must leave bootstrap available to a subsequent request.
        let response = setup_with_workers(
            AppState::for_test(pool).await,
            SetupRequest {
                setup_token: Some("setup-token-test-only".into()),
                organization_name: "Entropy test".into(),
                name: "Owner".into(),
                email: "owner@example.com".into(),
                password: "correct horse battery staple".into(),
            },
            &PASSWORD_WORKERS,
        )
        .await
        .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
    }

    #[tokio::test]
    async fn password_verification_records_failures_for_known_and_unknown_accounts() {
        let password = "correct horse battery staple";
        let stored = hash_password(password.into(), &crate::auth::PASSWORD_WORKERS)
            .await
            .unwrap();
        for stored in [Some(stored), None] {
            let throttle = SignInThrottle::default();
            let ip = "192.0.2.1".parse().unwrap();
            if stored.is_some() {
                // Successful verification must release reservations without charging failures.
                for _ in 0..6 {
                    let mut attempt = throttle.begin(ip).unwrap();
                    attempt.account("owner@example.com".into()).unwrap();
                    assert!(
                        check_password(
                            password.into(),
                            stored.clone(),
                            attempt,
                            PASSWORD_WORKERS.acquire().await.unwrap(),
                        )
                        .await
                        .unwrap()
                    );
                }
            }
            for _ in 0..5 {
                let mut attempt = throttle.begin(ip).unwrap();
                attempt.account("owner@example.com".into()).unwrap();
                assert!(
                    !check_password(
                        "incorrect password".into(),
                        stored.clone(),
                        attempt,
                        PASSWORD_WORKERS.acquire().await.unwrap(),
                    )
                    .await
                    .unwrap()
                );
            }
            let mut rejected = throttle.begin(ip).unwrap();
            assert!(rejected.account("owner@example.com".into()).is_err());
        }
    }

    #[tokio::test]
    async fn throttled_sign_in_skips_password_workers_and_database() {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
            .unwrap();
        let peer: std::net::SocketAddr = "192.0.2.1:1234".parse().unwrap();
        static WORKERS: PasswordWorkers = PasswordWorkers::new();
        let _workers = WORKERS.running.acquire_many(4).await.unwrap();
        let _queue = WORKERS
            .waiting
            .acquire_many(WORKERS.waiting.available_permits() as u32)
            .await
            .unwrap();
        for by_ip in [false, true] {
            let throttle = SignInThrottle::default();
            for _ in 0..if by_ip { 20 } else { 5 } {
                let mut attempt = throttle.begin(peer.ip()).unwrap();
                if !by_ip {
                    attempt.account("owner@example.com".into()).unwrap();
                }
                attempt.failed();
            }
            let app = app_with_workers(
                AppState {
                    sign_in_throttle: throttle,
                    ..AppState::with_test_pool(pool.clone())
                },
                &WORKERS,
            );
            for forwarded in ["198.51.100.1", "198.51.100.2"] {
                let request = Request::post("/api/v1/session")
                    .extension(ConnectInfo(peer))
                    .header(header::CONTENT_TYPE, "application/json")
                    .header("x-forwarded-for", forwarded)
                    .body(axum::body::Body::from(
                        json!({

                            "email": " Owner@Example.com ", "password": "incorrect password"
                        })
                        .to_string(),
                    ))
                    .unwrap();
                let response = tokio::time::timeout(
                    std::time::Duration::from_secs(1),
                    app.clone().oneshot(request),
                )
                .await
                .expect("throttled requests must not touch the database or wait for Argon2")
                .unwrap();
                assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
                assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
                assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
                assert!(!response.headers().contains_key(header::SET_COOKIE));
                let retry = response.headers()[header::RETRY_AFTER]
                    .to_str()
                    .unwrap()
                    .parse::<u64>()
                    .unwrap();
                assert!((1..=60).contains(&retry));
                let body = to_bytes(response.into_body(), 1024).await.unwrap();
                assert_eq!(
                    serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
                    json!({"error": "too many sign-in attempts"})
                );
            }
        }
    }

    #[tokio::test]
    async fn ipv6_prefix_failures_return_429_while_another_prefix_remains_usable() {
        let throttle = SignInThrottle::default();
        for n in 0..20 {
            throttle
                .begin(format!("2001:db8:abcd:1:{n}:1:2:{n}").parse().unwrap())
                .unwrap()
                .failed();
        }
        assert!(
            throttle
                .begin("2001:db8:abcd:2::1".parse().unwrap())
                .is_ok()
        );
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
            .unwrap();
        let app = crate::app(
            AppState {
                sign_in_throttle: throttle,
                ..AppState::with_test_pool(pool)
            },
            Default::default(),
        );
        let request = Request::post("/api/v1/session")
            .extension(ConnectInfo(
                "[2001:db8:abcd:1:ffff:ffff:ffff:ffff]:1234"
                    .parse::<std::net::SocketAddr>()
                    .unwrap(),
            ))
            .header(header::CONTENT_TYPE, "application/json")
            .body(axum::body::Body::from(
                json!({"email": "owner@example.com", "password": "incorrect password"}).to_string(),
            ))
            .unwrap();
        let response =
            tokio::time::timeout(std::time::Duration::from_secs(1), app.oneshot(request))
                .await
                .expect("same-prefix requests must be throttled before database access")
                .unwrap();
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(response.headers().contains_key(header::RETRY_AFTER));
    }

    #[tokio::test]
    async fn retry_after_rounds_up_and_is_never_zero() {
        for (millis, seconds) in [(0, "1"), (1, "1"), (1000, "1"), (1001, "2"), (60_000, "60")] {
            let response =
                ApiError::throttled(std::time::Duration::from_millis(millis)).into_response();
            assert_eq!(response.headers()[header::RETRY_AFTER], seconds);
        }
    }

    #[fukulow_test::test]
    async fn completed_setup_skips_password_workers_and_setup_lock(pool: sqlx::PgPool) {
        sqlx::query("INSERT INTO organizations (organization_id, name) VALUES ($1, 'Existing')")
            .bind(Uuid::new_v4())
            .execute(&pool)
            .await
            .unwrap();
        static WORKERS: PasswordWorkers = PasswordWorkers::new();
        let _workers = WORKERS.running.acquire_many(4).await.unwrap();
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("LOCK TABLE organizations IN EXCLUSIVE MODE")
            .execute(&mut *tx)
            .await
            .unwrap();

        for setup_token in [
            "setup-token-test-only".to_owned(),
            "another-test-only-token".to_owned(),
        ] {
            let app = app_with_workers(
                AppState {
                    setup_token: setup_token.clone(),
                    ..AppState::for_test(pool.clone()).await
                },
                &WORKERS,
            );
            let request = Request::post("/api/v1/setup")
                .header(header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    json!({
                        "setup_token": setup_token,
                        "organization_name": "Another organization",
                        "name": "Owner",
                        "email": "owner@example.com",
                        "password": "correct horse battery staple"
                    })
                    .to_string(),
                ))
                .unwrap();
            // Neither an Argon2 permit nor the authoritative setup lock is available.
            let response =
                tokio::time::timeout(std::time::Duration::from_secs(5), app.oneshot(request))
                    .await
                    .expect("completed setup must not wait for password workers or the setup lock")
                    .unwrap();
            assert_eq!(response.status(), StatusCode::CONFLICT);
            assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            let body = to_bytes(response.into_body(), 1024).await.unwrap();
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
                json!({"error": "setup already completed"})
            );
        }
    }
}

impl Auth {
    pub(crate) fn session_hash(&self) -> Vec<u8> {
        self.token_hash.clone()
    }
}

// Channel-owned fan-out composes this auth-owned live Session/Member projection.
pub(crate) fn notice_members_sql() -> &'static str {
    "SELECT u.organization_id,u.id,u.role,u.membership_revision,s.token_hash FROM users u JOIN account_sessions s ON s.account_id=u.account_id WHERE u.deactivated_at IS NULL AND s.expires_at>clock_timestamp()"
}

pub(crate) mod activity;
