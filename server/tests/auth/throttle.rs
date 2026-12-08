use super::support::{PASSWORD, app_state, body, request, router, setup, sign_in_from};
use crate::test_support::TestPools;
use axum::{
    http::{StatusCode, header},
    response::Response,
};
use fukulow_server::app;
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

async fn assert_throttled(response: Response) {
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
    assert!(!response.headers().contains_key(header::SET_COOKIE));
    assert!(
        (1..=60).contains(
            &response.headers()[header::RETRY_AFTER]
                .to_str()
                .unwrap()
                .parse::<u64>()
                .unwrap()
        )
    );
    assert_eq!(
        body(response).await,
        json!({"error": "too many sign-in attempts"})
    );
}

#[fukulow_test::test]
async fn failed_sign_ins_throttle_account_across_ips_but_not_other_accounts(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let app = router(&pools.app);
    setup(&app).await;
    sqlx::query("INSERT INTO accounts (id,email,password_hash) SELECT $1,'other@example.com',password_hash FROM accounts").bind(Uuid::new_v4()).execute(&pools.admin).await.unwrap();
    for n in 1..=5 {
        assert_eq!(
            sign_in_from(
                &app,
                &format!("192.0.2.{n}:1234"),
                None,
                " Owner@Example.com ",
                "incorrect password",
                None
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
    }
    assert_throttled(
        sign_in_from(
            &app,
            "192.0.2.6:1234",
            None,
            "owner@example.com",
            PASSWORD,
            None,
        )
        .await,
    )
    .await;
    assert_eq!(
        sign_in_from(
            &app,
            "192.0.2.1:1234",
            None,
            "other@example.com",
            PASSWORD,
            None
        )
        .await
        .status(),
        StatusCode::OK
    );
    advance_cleanup_interval_and_expire_throttle_window().await;
    assert_eq!(
        sign_in_from(
            &app,
            "192.0.2.1:1234",
            None,
            "owner@example.com",
            PASSWORD,
            None
        )
        .await
        .status(),
        StatusCode::OK
    );
}

#[fukulow_test::test]
async fn failed_sign_ins_throttle_ip_and_ignore_spoofed_forwarded_header_by_default(admin: PgPool) {
    let app_pool = TestPools::new(admin).await.app;
    let app = router(&app_pool);
    let first = setup(&app).await;
    let organization: Uuid = first["organization"]["organization_id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    for n in 1..=20 {
        // Unknown accounts count too; changing an untrusted header cannot split the IP budget.
        let response = sign_in_from(
            &app,
            "192.0.2.1:1234",
            Some(organization),
            &format!("unknown{n}@example.com"),
            "incorrect password",
            Some(&format!("198.51.100.{n}")),
        )
        .await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
    assert_throttled(
        sign_in_from(
            &app,
            "192.0.2.1:1234",
            None,
            "owner@example.com",
            PASSWORD,
            Some("203.0.113.99"),
        )
        .await,
    )
    .await;
    assert_eq!(
        sign_in_from(
            &app,
            "192.0.2.2:1234",
            Some(organization),
            "owner@example.com",
            PASSWORD,
            Some("203.0.113.99")
        )
        .await
        .status(),
        StatusCode::OK
    );
    tokio::time::pause();
    tokio::time::advance(std::time::Duration::from_secs(61)).await;
    tokio::time::resume();
    assert_eq!(
        sign_in_from(
            &app,
            "192.0.2.1:1234",
            None,
            "owner@example.com",
            PASSWORD,
            None
        )
        .await
        .status(),
        StatusCode::OK
    );
}

#[fukulow_test::test]
async fn trusted_proxy_uses_rightmost_client_ip_and_omitted_organization_shares_account_budget(
    admin: PgPool,
) {
    let app_pool = TestPools::new(admin).await.app;
    let first = setup(&router(&app_pool)).await;
    for peers in ["192.0.2.1", "192.0.2.0/24", "2001:db8::/32, 192.0.2.0/24"] {
        let mut state = app_state(app_pool.clone());
        state.sign_in_throttle = fukulow_server::auth::SignInThrottle::with_proxy_config(
            Some(peers),
            Some("x-forwarded-for"),
        )
        .unwrap();
        let app = app(state, Default::default());
        let organization: Uuid = first["organization"]["organization_id"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap();
        for n in 1..=20 {
            assert_eq!(
                sign_in_from(
                    &app,
                    "192.0.2.1:1234",
                    Some(organization),
                    &format!("unknown{n}@example.com"),
                    "incorrect password",
                    Some("spoofed, 198.51.100.1")
                )
                .await
                .status(),
                StatusCode::UNAUTHORIZED
            );
        }
        assert_throttled(
            sign_in_from(
                &app,
                "192.0.2.1:1234",
                None,
                "owner@example.com",
                PASSWORD,
                Some("198.51.100.99, 198.51.100.1"),
            )
            .await,
        )
        .await;
        // The second real client behind the same proxy remains unaffected.
        for _ in 0..6 {
            assert_eq!(
                sign_in_from(
                    &app,
                    "192.0.2.1:1234",
                    None,
                    "owner@example.com",
                    PASSWORD,
                    Some("198.51.100.2")
                )
                .await
                .status(),
                StatusCode::OK
            );
        }
        for n in 1..=5 {
            assert_eq!(
                sign_in_from(
                    &app,
                    "192.0.2.1:1234",
                    if n % 2 == 0 { Some(organization) } else { None },
                    " Owner@Example.com ",
                    "incorrect password",
                    Some("198.51.100.2")
                )
                .await
                .status(),
                StatusCode::UNAUTHORIZED
            );
        }
        assert_throttled(
            sign_in_from(
                &app,
                "192.0.2.1:1234",
                Some(organization),
                "owner@example.com",
                PASSWORD,
                Some("198.51.100.3"),
            )
            .await,
        )
        .await;
    }
}

async fn advance_cleanup_interval_and_expire_throttle_window() {
    // Pause only between SQL operations; network I/O needs a running clock.
    tokio::time::pause();
    tokio::time::advance(std::time::Duration::from_secs(61)).await;
    tokio::time::resume();
}

#[fukulow_test::test]
async fn web_and_native_share_account_and_ip_failure_budgets(admin: PgPool) {
    let app_pool = TestPools::new(admin).await.app;
    setup(&router(&app_pool)).await;
    for by_ip in [false, true] {
        let app = router(&app_pool);
        for n in 0..if by_ip { 20 } else { 5 } {
            let path = if n % 2 == 0 {
                "/api/v1/session"
            } else {
                "/api/v1/native/session"
            };
            let email = if by_ip {
                format!("unknown{n}@example.com")
            } else {
                " Owner@Example.com ".into()
            };
            assert_eq!(
                request(
                    &app,
                    "POST",
                    path,
                    json!({"email":email,"password":"incorrect password"}),
                    &[]
                )
                .await
                .status(),
                401
            );
        }
        for path in ["/api/v1/session", "/api/v1/native/session"] {
            let response = request(
                &app,
                "POST",
                path,
                json!({"email":"owner@example.com","password":PASSWORD}),
                &[],
            )
            .await;
            assert!(
                response
                    .headers()
                    .contains_key(header::CONTENT_SECURITY_POLICY)
            );
            assert_throttled(response).await;
        }
    }
}
