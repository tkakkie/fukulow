use axum::{
    Json,
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::AppState;

use super::{
    Action, Actor, ApiError, ApiJson, ErrorBody, Identity, Member, Organization,
    OrganizationCapabilities, PASSWORD_WORKERS, PasswordWorkers, Resource, Role, authorization,
    email, hash_password, validate_text,
};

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

pub(super) async fn setup_with_workers(
    state: AppState,
    input: SetupRequest,
    workers: &'static PasswordWorkers,
) -> Result<Response, ApiError> {
    setup_with_hash(state, input, |password| hash_password(password, workers)).await
}

pub(super) async fn setup_with_hash<
    Hash: std::future::Future<Output = Result<String, ApiError>>,
>(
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
