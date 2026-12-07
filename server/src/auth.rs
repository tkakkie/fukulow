#[cfg(test)]
use axum::extract::{ConnectInfo, Request};
use axum::{
    Json,
    extract::{FromRequestParts, Path, State},
    http::{StatusCode, header, request::Parts},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
#[cfg(test)]
use subtle::ConstantTimeEq;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::AppState;

pub mod authorization;
pub mod history;
pub use authorization::{Action, Actor, Capability, OrganizationCapabilities, Resource, authorize};
#[cfg(test)]
mod admission_tests;
mod api_json;
mod cleanup;
mod credential;
#[cfg(test)]
mod credential_tests;
mod entropy;
mod error;
mod identity;
mod input;
#[cfg(test)]
mod internal_error_tests;
pub mod invites;
mod me;
pub mod members;
mod password;
pub mod security;
#[cfg(test)]
mod text_input_tests;
#[cfg(test)]
use password::check_password;
use password::{PasswordWorkers, hash_password};
mod session;
mod setup;
mod sign_in;
mod sign_out;
mod throttle;
pub use api_json::ApiJson;
pub use cleanup::SessionCleanup;
#[cfg(test)]
use credential::cookie_name;
use credential::{COOKIE, SECURE_COOKIE, credential_hash};
use entropy::fill_random;
pub use error::{ApiError, ErrorBody};
pub(crate) use error::{ApiErrorDetail, RetryAfterSeconds};
pub(crate) use identity::ALL_ROLES;
pub use identity::{Account, AccountIdentity, Identity, Member, Organization, Role};
use input::email;
pub(crate) use input::validate_text;
pub(crate) use me::{__path_me, __path_organization_me};
pub use me::{me, organization_me};
pub(crate) use session::report_session_check_failure;
pub use session::{SessionChanges, SubscriptionRecheck, SubscriptionScope};
pub(crate) use setup::{__path_setup, __path_setup_status};
pub use setup::{SetupRequest, SetupStatus, setup, setup_status};
#[cfg(test)]
use setup::{setup_with_hash, setup_with_workers};
pub(crate) use sign_in::{__path_native_sign_in, __path_sign_in};
pub use sign_in::{NativeSessionResponse, SessionResponse, SignInRequest, native_sign_in, sign_in};
#[cfg(test)]
use sign_in::{sign_in_with_entropy, web_sign_in_with_entropy};
pub(crate) use sign_out::__path_sign_out;
pub use sign_out::sign_out;
pub use throttle::{AccountSecurityThrottle, SignInThrottle};

static PASSWORD_WORKERS: PasswordWorkers = PasswordWorkers::new();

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
