use super::support::{PASSWORD, body, request, router_with_cookie_security, setup};
use crate::test_support::TestPools;
use axum::http::{StatusCode, header};
use serde_json::{Value, json};
use sqlx::PgPool;

#[fukulow_test::test(migrations = false)]
async fn cookie_only_migration_revokes_preexisting_web_and_native_sessions(admin: PgPool) {
    let migrations = sqlx::migrate::Migrator::new(std::path::Path::new(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/migrations"
    )))
    .await
    .unwrap();
    for migration in migrations.iter().filter(|m| m.version < 202611110197) {
        sqlx::raw_sql(&migration.sql).execute(&admin).await.unwrap();
    }
    // Current setup code calls the #314 bootstrap check; the old schema lacks it.
    sqlx::raw_sql(
        "CREATE FUNCTION fukulow_setup_required() RETURNS boolean LANGUAGE sql STABLE \
         AS $$ SELECT NOT EXISTS (SELECT 1 FROM public.organizations) $$",
    )
    .execute(&admin)
    .await
    .unwrap();
    // This migration predates tenant RLS. Keep its schema and use production grants.
    let pools = TestPools::new(admin).await;
    let app = router_with_cookie_security(&pools.app, false);
    setup(&app).await;
    let input = json!({"email":"owner@example.com", "password":PASSWORD});
    let web = request(&app, "POST", "/api/v1/session", input.clone(), &[]).await;
    assert_eq!(web.status(), StatusCode::OK);
    let cookie = web.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    let web_bearer = format!("Bearer {}", cookie.split_once('=').unwrap().1);
    let native = request(&app, "POST", "/api/v1/native/session", input.clone(), &[]).await;
    assert_eq!(native.status(), StatusCode::OK);
    let native_bearer = format!("Bearer {}", body(native).await["token"].as_str().unwrap());
    let credentials = [
        ("cookie", cookie.as_str()),
        ("authorization", web_bearer.as_str()),
        ("authorization", native_bearer.as_str()),
    ];
    for credential in credentials {
        assert_eq!(
            request(&app, "GET", "/api/v1/me", Value::Null, &[credential])
                .await
                .status(),
            StatusCode::OK
        );
    }
    sqlx::raw_sql(include_str!(
        "../../migrations/202611110197_revoke_exposed_sessions.sql"
    ))
    .execute(&pools.admin)
    .await
    .unwrap();
    for credential in credentials {
        assert_eq!(
            request(&app, "GET", "/api/v1/me", Value::Null, &[credential])
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }
    let sessions: i64 = sqlx::query_scalar("SELECT count(*) FROM account_sessions")
        .fetch_one(&pools.admin)
        .await
        .unwrap();
    assert_eq!(sessions, 0);
    let fresh = request(&app, "POST", "/api/v1/native/session", input, &[]).await;
    assert_eq!(fresh.status(), StatusCode::OK);
    let fresh_bearer = format!("Bearer {}", body(fresh).await["token"].as_str().unwrap());
    assert_eq!(
        request(
            &app,
            "GET",
            "/api/v1/me",
            Value::Null,
            &[("authorization", &fresh_bearer)]
        )
        .await
        .status(),
        StatusCode::OK
    );
}
