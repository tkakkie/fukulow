use super::{AppPools, PoolConfig};
use futures_util::FutureExt;
use sqlx::{PgConnection, PgPool};
use std::{cell::RefCell, future::Future, panic::AssertUnwindSafe, sync::Arc, time::Duration};
use tokio::sync::OnceCell;

struct AppPool {
    admin: PgPool,
    app: Arc<OnceCell<AppPools>>,
}

tokio::task_local! {
    static APP_POOLS: RefCell<Vec<AppPool>>;
}

pub async fn run<F: Future>(test: F) -> F::Output {
    run_with_close_timeout(test, Duration::from_secs(10)).await
}

pub(crate) async fn run_with_close_timeout<F: Future>(
    test: F,
    close_timeout: Duration,
) -> F::Output {
    APP_POOLS
        .scope(RefCell::new(Vec::new()), async {
            let result = AssertUnwindSafe(test).catch_unwind().await;
            let pools = APP_POOLS.with(|pools| pools.take());
            let timeouts = close_app_pools(pools, close_timeout).await;
            match result {
                Ok(output) => {
                    assert!(timeouts.is_empty(), "{}", timeouts.join("\n"));
                    output
                }
                Err(panic) => std::panic::resume_unwind(panic),
            }
        })
        .await
}

async fn close_app_pools(pools: Vec<AppPool>, close_timeout: Duration) -> Vec<String> {
    let mut timeouts = Vec::new();
    for (index, pool) in pools.into_iter().enumerate() {
        let Some(app) = pool.app.get() else { continue };
        let close =
            |pool: PgPool| async move { tokio::time::timeout(close_timeout, pool.close()).await };
        let (general, preflight, admitted) = tokio::join!(
            close(app.general.clone()),
            close(app.send_preflight.clone()),
            close(app.send_admitted.clone()),
        );
        for (name, result) in [
            ("general", general),
            ("send_preflight", preflight),
            ("send_admitted", admitted),
        ] {
            if result.is_ok() {
                continue;
            }
            let message = format!(
                "timed out after {close_timeout:?} closing app pool #{} {name} (database {:?}); \
                 a checked-out connection may have leaked",
                index + 1,
                app.general.connect_options().get_database(),
            );
            // Cleanup must not replace a panic from the test body.
            eprintln!("{message}");
            timeouts.push(message);
        }
    }
    timeouts
}

pub fn app_pools(general: PgPool) -> AppPools {
    if let Ok(Some(pools)) = APP_POOLS.try_with(|pools| {
        pools
            .borrow()
            .iter()
            .filter_map(|entry| entry.app.get())
            .find(|pools| std::ptr::eq(pools.general.options(), general.options()))
            .cloned()
    }) {
        return pools;
    }
    // Explicit fault-injection pools keep their configured general capacity.
    let mut pools = lazy_split(&general, general.connect_options().as_ref().clone());
    pools.general = general;
    pools
}

fn lazy_split(source: &PgPool, options: sqlx::postgres::PgConnectOptions) -> AppPools {
    let max = source.options().get_max_connections().clamp(3, 100);
    PoolConfig::configured(Some(&max.to_string()), None)
        .unwrap()
        .connect_lazy_split(options, source.options().get_idle_timeout())
}

pub(crate) const APP_ROLE: &str = "fukulow_sqlx_test_app";

pub(crate) async fn assert_restricted_role(connection: &mut PgConnection, role: &str) {
    let restricted: bool = sqlx::query_scalar(
        "SELECT rolcanlogin AND NOT (rolsuper OR rolbypassrls OR rolcreatedb OR
            rolcreaterole OR rolinherit OR rolreplication)
            AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid OR roleid = r.oid)
            AND NOT EXISTS (SELECT FROM pg_shdepend WHERE refclassid = 'pg_authid'::regclass
                AND refobjid = r.oid AND deptype = 'o')
         FROM pg_roles r WHERE rolname = $1",
    )
    .bind(role)
    .fetch_one(connection)
    .await
    .unwrap();
    assert!(
        restricted,
        "test app role {role} must be restricted and own nothing"
    );
}

/// Use `let pools = TestPools::new(pool).await` in a `#[fukulow_test::test]`.
/// Pass `pools.app` to application state/queries; keep fixtures, migrations, DDL
/// and fault injection on `pools.admin`. Never use this against a shared cluster.
/// The test-only role persists across runs; no real `fukulow_app` is changed.
/// The test harness closes every app pool before returning to SQLx, even when
/// application state or background tasks retain pool handles. Apps over the same
/// admin pool share one restricted split, including concurrent initialization.
/// The library re-exports this helper through `crate::test_support`. Integration
/// tests include this file by `#[path]` through `tests/support/pools.rs`
/// (`TestPools`, `run`) or directly from `tests/test_pools.rs`, which also tests
/// `run_with_close_timeout`.
pub struct TestPools {
    pub admin: PgPool,
    pub app: PgPool,
}

impl TestPools {
    pub async fn new(admin: PgPool) -> Self {
        assert!(
            APP_POOLS.try_with(|_| ()).is_ok(),
            "TestPools requires #[fukulow_test::test] to close app pools before SQLx teardown"
        );
        let cell = APP_POOLS.with(|pools| {
            let mut pools = pools.borrow_mut();
            if let Some(pool) = pools.iter().find(|pool| {
                std::ptr::eq(pool.admin.options(), admin.options())
                    && pool.app.get().is_none_or(|app| !app.general.is_closed())
            }) {
                return pool.app.clone();
            }
            let app = Arc::new(OnceCell::new());
            pools.push(AppPool {
                admin: admin.clone(),
                app: app.clone(),
            });
            app
        });
        let app = cell
            .get_or_init(|| Self::open(&admin))
            .await
            .general
            .clone();
        Self { admin, app }
    }

    async fn open(admin: &PgPool) -> AppPools {
        let mut transaction = admin.begin().await.unwrap();
        // Serialize grants when callers initialize the same test database together.
        // Advisory locks are database-local; role creation also handles cross-DB races.
        sqlx::query("SELECT pg_advisory_xact_lock(314, 1)")
            .execute(&mut *transaction)
            .await
            .unwrap();
        sqlx::raw_sql(
            "DO $$ BEGIN
                IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'fukulow_sqlx_test_app') THEN
                    BEGIN
                        CREATE ROLE fukulow_sqlx_test_app LOGIN NOSUPERUSER NOBYPASSRLS
                            NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION
                            PASSWORD 'sqlx-app-test-only';
                    EXCEPTION WHEN duplicate_object OR unique_violation THEN
                        -- Concurrent CREATE ROLE can race at pg_authid's unique index.
                        NULL;
                    END;
                END IF;
            END $$;",
        )
        .execute(&mut *transaction)
        .await
        .unwrap();
        assert_restricted_role(&mut transaction, APP_ROLE).await;
        // Production SQL hardcodes its role. Substitute only that identifier,
        // keeping database/schema/table/sequence/default grants single-sourced.
        let grants = include_str!("../../../deploy/db-grants.sql").replace("fukulow_app", APP_ROLE);
        sqlx::raw_sql(&grants)
            .execute(&mut *transaction)
            .await
            .unwrap();
        transaction.commit().await.unwrap();
        // Closed pools may retain handles until teardown. SQLx parent permits are
        // returned only on Drop, so keep the app budget independent of the admin pool.
        lazy_split(
            admin,
            admin
                .connect_options()
                .as_ref()
                .clone()
                .username(APP_ROLE)
                .password("sqlx-app-test-only"),
        )
    }
}
