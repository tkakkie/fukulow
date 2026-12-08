use axum::{
    Json,
    extract::{ConnectInfo, State},
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::AppState;

use super::{
    AccountIdentity, Action, Actor, ApiError, ApiJson, ErrorBody, PASSWORD_WORKERS,
    PasswordWorkers, Resource, RetryAfterSeconds, authorization,
    credential::{clear_legacy_cookie, cookie},
    email, fill_random,
    identity::account_identity,
    password::check_password,
    session::SESSION_SECONDS,
};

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

pub(super) async fn web_sign_in_with_entropy(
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

pub(super) async fn sign_in_with_entropy(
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
