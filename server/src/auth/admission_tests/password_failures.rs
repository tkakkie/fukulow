use super::*;
use crate::test_support::{TestPools, http::assert_internal_error};

const OWNER: &str = "owner@example.com";
const UNKNOWN: &str = "unknown@example.com";
const PASSWORD: &str = "correct horse battery staple";

#[fukulow_test::test]
async fn setup_password_task_panic_returns_internal_error(pool: sqlx::PgPool) {
    setup_password_failure(pool, || panic!("injected setup password task panic")).await;
}

#[fukulow_test::test]
async fn setup_password_hash_error_returns_internal_error(pool: sqlx::PgPool) {
    setup_password_failure(pool, || Err(ApiError::bad_request())).await;
}

async fn setup_password_failure(
    pool: sqlx::PgPool,
    fail: impl Fn() -> Result<(), ApiError> + Send + Sync + 'static,
) {
    let pools = TestPools::new(pool).await;
    let mut state = AppState::for_test(pools.app).await;
    let calls = Arc::new(AtomicUsize::new(0));
    let observed = calls.clone();
    state.entropy = Entropy::new(move |bytes| {
        if observed.fetch_add(1, Ordering::Relaxed) == 0 {
            assert_eq!(bytes.len(), 16);
            fail()?;
        }
        Entropy::default().fill(bytes)
    });
    let workers = Box::leak(Box::new(PasswordWorkers::new()));
    let running = workers.running.available_permits();
    let waiting = workers.waiting.available_permits();
    let app = tests::app_with_workers(state, workers);
    let setup = || {
        Request::post("/api/v1/setup")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "organization_name": "Password failure",
                    "setup_token": "setup-token-test-only",
                    "name": "Owner",
                    "email": OWNER,
                    "password": PASSWORD
                })
                .to_string(),
            ))
            .unwrap()
    };

    assert_internal_error(app.clone().oneshot(setup()).await.unwrap()).await;
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert_eq!(workers.running.available_permits(), running);
    assert_eq!(workers.waiting.available_permits(), waiting);
    assert_eq!(account_rows(&pools.admin).await, json!([]));
    assert_no_sessions(&pools.admin).await;
    let tenants: (i64, i64) =
        sqlx::query_as("SELECT (SELECT count(*) FROM organizations), (SELECT count(*) FROM users)")
            .fetch_one(&pools.admin)
            .await
            .unwrap();
    assert_eq!(tenants, (0, 0));

    assert_eq!(
        app.oneshot(setup()).await.unwrap().status(),
        StatusCode::CREATED
    );
}

#[fukulow_test::test]
async fn sign_in_password_task_panic_returns_internal_error(pool: sqlx::PgPool) {
    sign_in_password_failure(pool, OWNER, |workers| {
        *workers.on_start.lock().unwrap() =
            Some(Box::new(|| panic!("injected sign-in password task panic")));
    })
    .await;
}

#[fukulow_test::test]
async fn sign_in_argon2_allocation_error_returns_internal_error(pool: sqlx::PgPool) {
    sign_in_password_failure(pool, UNKNOWN, |workers| {
        workers.fail_hash_allocation.store(true, Ordering::Relaxed);
    })
    .await;
}

async fn sign_in_password_failure(
    pool: sqlx::PgPool,
    email: &str,
    inject: impl FnOnce(&PasswordWorkers),
) {
    let pools = TestPools::new(pool).await;
    let state = credential_tests::fixture(pools.app).await;
    let accounts = account_rows(&pools.admin).await;
    let workers = Box::leak(Box::new(PasswordWorkers::new()));
    let running = workers.running.available_permits();
    let waiting = workers.waiting.available_permits();
    let entropy_calls = Arc::new(AtomicUsize::new(0));
    let app = app_counting_entropy(state.clone(), workers, entropy_calls.clone());
    inject(workers);
    let path = "/api/v1/session";
    let response = app
        .clone()
        .oneshot(request(path, email, PASSWORD))
        .await
        .unwrap();

    assert_internal_error(response).await;
    assert_eq!(
        entropy_calls.load(Ordering::Relaxed),
        usize::from(email == UNKNOWN)
    );
    assert_eq!(workers.running.available_permits(), running);
    assert_eq!(workers.waiting.available_permits(), waiting);
    assert_eq!(state.sign_in_throttle.pending_counts(), (0, 0));
    assert_eq!(account_rows(&pools.admin).await, accounts);
    assert_no_sessions(&pools.admin).await;

    let retry = app.oneshot(request(path, OWNER, PASSWORD)).await.unwrap();
    assert_eq!(retry.status(), StatusCode::OK);
    assert!(retry.headers().contains_key(header::SET_COOKIE));
    assert_eq!(state.sign_in_throttle.pending_counts(), (0, 0));
    assert_failure_budgets_available(&state.sign_in_throttle, email);
}

async fn account_rows(pool: &sqlx::PgPool) -> Value {
    sqlx::query_scalar("SELECT COALESCE(jsonb_agg(to_jsonb(a) ORDER BY id), '[]') FROM accounts a")
        .fetch_one(pool)
        .await
        .unwrap()
}
