use super::session_credentials::{
    assert_session_ended, bearer_value, cookie_pair, cookie_token, session_token, set_cookie,
};
use super::support::{
    PASSWORD, body, request, router, router_with_cookie_security, setup, sign_in, two_organizations,
};
use crate::test_support::TestPools;
use axum::http::{StatusCode, header};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

#[fukulow_test::test]
async fn sign_in_cookie_bearer_and_sign_out(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let app = router(&pools.app);
    let identity = setup(&app).await;
    let organization_id = identity["organization"]["organization_id"]
        .as_str()
        .unwrap();
    assert_eq!(
        sign_in(&app, "incorrect password").await.status(),
        StatusCode::UNAUTHORIZED
    );
    let unknown = request(
        &app,
        "POST",
        "/api/v1/session",
        json!({"email": "unknown@example.com", "password": PASSWORD}),
        &[],
    )
    .await;
    assert_eq!(unknown.status(), StatusCode::UNAUTHORIZED);
    let response = request(
        &app,
        "POST",
        "/api/v1/session",
        json!({"email":"owner@example.com", "password":PASSWORD}),
        &[],
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let cookie = set_cookie(&response).to_owned();
    for flag in [
        "HttpOnly",
        "Secure",
        "SameSite=Strict",
        "Path=/",
        "Max-Age=2592000",
    ] {
        assert!(cookie.contains(flag));
    }
    let cookie = cookie_pair(&cookie);
    let session = body(response).await;
    assert_eq!(session.as_object().unwrap().len(), 3);
    assert!(session.get("token").is_none());
    let token = cookie_token(cookie);
    let bearer = bearer_value(token);
    for headers in [[("cookie", cookie)], [("authorization", bearer.as_str())]] {
        let response = request(&app, "GET", "/api/v1/me", Value::Null, &headers).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(body(response).await, session["identity"]);
    }
    // Raw credentials must never be persisted.
    let hashes: Vec<Vec<u8>> =
        sqlx::query_scalar("SELECT token_hash FROM account_sessions WHERE account_id IN (SELECT account_id FROM users WHERE organization_id = $1)")
            .bind(organization_id.parse::<Uuid>().unwrap())
            .fetch_all(&pools.admin)
            .await
            .unwrap();
    assert_eq!(hashes.len(), 1);
    assert_eq!(hashes[0].len(), 32);
    assert_ne!(hashes[0], token.as_bytes());
    let other = body(sign_in(&app, PASSWORD).await).await;
    let other_bearer = bearer_value(session_token(&other));
    let response = request(
        &app,
        "DELETE",
        "/api/v1/session",
        Value::Null,
        &[("cookie", cookie)],
    )
    .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert!(
        response.headers()[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .contains("Max-Age=0")
    );
    assert_session_ended(&app, ("cookie", cookie)).await;
    assert_session_ended(&app, ("authorization", &bearer)).await;
    assert_eq!(
        request(
            &app,
            "GET",
            "/api/v1/me",
            Value::Null,
            &[("authorization", &other_bearer)]
        )
        .await
        .status(),
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            "/api/v1/session",
            Value::Null,
            &[("authorization", &other_bearer)]
        )
        .await
        .status(),
        StatusCode::NO_CONTENT
    );
    assert_session_ended(&app, ("authorization", &other_bearer)).await;
}

#[fukulow_test::test]
async fn session_tags_label_authenticated_responses_without_granting_access(admin: PgPool) {
    const TAG: &str = "x-fukulow-session-tag";
    let pools = TestPools::new(admin).await;
    let app = router(&pools.app);
    let identity = setup(&app).await;
    let org = identity["organization"]["organization_id"]
        .as_str()
        .unwrap();
    let web = request(
        &app,
        "POST",
        "/api/v1/session",
        json!({"email":"owner@example.com", "password":PASSWORD}),
        &[],
    )
    .await;
    assert_eq!(web.status(), StatusCode::OK);
    let cookie = cookie_pair(set_cookie(&web)).to_owned();
    let web_tag = web.headers()[TAG].to_str().unwrap().to_owned();
    assert_eq!(body(web).await["session_tag"], web_tag);
    let native = sign_in(&app, PASSWORD).await;
    assert_eq!(native.status(), StatusCode::OK);
    let native_tag = native.headers()[TAG].to_str().unwrap().to_owned();
    let native = body(native).await;
    assert_eq!(native["session_tag"], native_tag);
    assert_ne!(web_tag, native_tag);
    let bearer = bearer_value(session_token(&native));
    for (credential, tag) in [
        (("cookie", cookie.as_str()), &web_tag),
        (("authorization", bearer.as_str()), &native_tag),
    ] {
        for path in [
            "/api/v1/me".to_owned(),
            format!("/api/v1/orgs/{org}/me"),
            "/api/v1/me".to_owned(),
        ] {
            let response = request(&app, "GET", &path, Value::Null, &[credential]).await;
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.headers()[TAG], tag.as_str());
        }
        let unknown = format!("/api/v1/orgs/{}/me", Uuid::new_v4());
        let denied = request(&app, "GET", &unknown, Value::Null, &[credential]).await;
        assert_eq!(denied.status(), StatusCode::NOT_FOUND);
        assert_eq!(denied.headers()[TAG], tag.as_str());
        let public = request(&app, "GET", "/api/v1/health", Value::Null, &[credential]).await;
        assert_eq!(public.status(), StatusCode::OK);
        assert!(!public.headers().contains_key(TAG));
        let tag_bearer = bearer_value(tag);
        let tag_cookie = format!("__Host-fukulow_session={tag}");
        for headers in [
            vec![],
            vec![("authorization", tag_bearer.as_str())],
            vec![("cookie", tag_cookie.as_str())],
        ] {
            let unauthorized = request(&app, "GET", "/api/v1/me", Value::Null, &headers).await;
            assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
            assert!(!unauthorized.headers().contains_key(TAG));
        }
        let signed_out = request(
            &app,
            "DELETE",
            "/api/v1/session",
            Value::Null,
            &[credential],
        )
        .await;
        assert_eq!(signed_out.status(), StatusCode::NO_CONTENT);
        assert_eq!(signed_out.headers()[TAG], tag.as_str());
        let ended = request(&app, "GET", "/api/v1/me", Value::Null, &[credential]).await;
        assert_eq!(ended.status(), StatusCode::UNAUTHORIZED);
        assert!(!ended.headers().contains_key(TAG));
    }
}

#[fukulow_test::test]
async fn offline_restore_ends_every_account_session_and_preserves_members(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let app = router(&pools.app);
    let (_, second) = two_organizations(&pools.admin, &app).await;
    sqlx::query("INSERT INTO accounts (id, email, password_hash) SELECT gen_random_uuid(), 'second@example.com', password_hash FROM accounts LIMIT 1")
        .execute(&pools.admin).await.unwrap();
    sqlx::query("INSERT INTO users (organization_id, id, account_id, name, role) SELECT $1, gen_random_uuid(), id, 'Second', 'member' FROM accounts WHERE email = 'second@example.com'")
        .bind(second).execute(&pools.admin).await.unwrap();
    let members: String = sqlx::query_scalar(
        "SELECT jsonb_agg(to_jsonb(u) ORDER BY organization_id, id)::text FROM users u",
    )
    .fetch_one(&pools.admin)
    .await
    .unwrap();
    let mut credentials = Vec::new();
    for email in [
        "owner@example.com",
        "owner@example.com",
        "second@example.com",
    ] {
        let response = request(
            &app,
            "POST",
            "/api/v1/session",
            json!({"email": email, "password": PASSWORD}),
            &[],
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let cookie = cookie_pair(set_cookie(&response)).to_owned();
        let response = request(
            &app,
            "POST",
            "/api/v1/native/session",
            json!({"email": email, "password": PASSWORD}),
            &[],
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let session = body(response).await;
        credentials.push((cookie, bearer_value(session_token(&session))));
    }
    for (cookie, bearer) in &credentials {
        for headers in [
            [("cookie", cookie.as_str())],
            [("authorization", bearer.as_str())],
        ] {
            assert_eq!(
                request(&app, "GET", "/api/v1/me", Value::Null, &headers)
                    .await
                    .status(),
                StatusCode::OK
            );
        }
    }
    sqlx::raw_sql(include_str!("../../src/auth/end-all-sessions.sql"))
        .execute(&pools.admin)
        .await
        .unwrap();
    let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM account_sessions")
        .fetch_one(&pools.admin)
        .await
        .unwrap();
    assert_eq!(remaining, 0);
    for (cookie, bearer) in &credentials {
        assert_session_ended(&app, ("cookie", cookie)).await;
        assert_session_ended(&app, ("authorization", bearer)).await;
    }
    let after: String = sqlx::query_scalar(
        "SELECT jsonb_agg(to_jsonb(u) ORDER BY organization_id, id)::text FROM users u",
    )
    .fetch_one(&pools.admin)
    .await
    .unwrap();
    assert_eq!(members, after);
    assert_eq!(sign_in(&app, PASSWORD).await.status(), StatusCode::OK);
}

#[fukulow_test::test]
async fn invalid_expired_and_ambiguous_credentials_are_refused(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let app = router(&pools.app);
    let identity = setup(&app).await;
    let id = identity["organization"]["organization_id"]
        .as_str()
        .unwrap();
    let session = body(sign_in(&app, PASSWORD).await).await;
    let token = session_token(&session);
    let cookie = format!("__Host-fukulow_session={token}");
    let bearer = bearer_value(token);
    let duplicate_cookie = format!("{cookie}; {cookie}");
    let forged = format!("Bearer {id}.{}", "0".repeat(64));
    for headers in [
        vec![],
        vec![("authorization", "Bearer garbage")],
        vec![("authorization", forged.as_str())],
        vec![("cookie", duplicate_cookie.as_str())],
        vec![
            ("authorization", "Basic invalid"),
            ("cookie", cookie.as_str()),
        ],
        vec![
            ("authorization", bearer.as_str()),
            ("authorization", bearer.as_str()),
        ],
    ] {
        assert_eq!(
            request(&app, "GET", "/api/v1/me", Value::Null, &headers)
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }
    sqlx::query(
        "UPDATE account_sessions SET expires_at = now() - interval '1 second' WHERE account_id IN (SELECT account_id FROM users WHERE organization_id = $1)",
    )
    .bind(id.parse::<Uuid>().unwrap())
    .execute(&pools.admin)
    .await
    .unwrap();
    assert_eq!(
        request(
            &app,
            "GET",
            "/api/v1/me",
            Value::Null,
            &[("authorization", &bearer)]
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        request(
            &app,
            "GET",
            "/api/v1/me",
            Value::Null,
            &[("cookie", &cookie)]
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED
    );
}

#[fukulow_test::test]
async fn legacy_cookie_cannot_shadow_secure_identity_and_host_cookie_is_ignored_on_http(
    admin: PgPool,
) {
    let pools = TestPools::new(admin).await;
    let secure = router(&pools.app);
    let victim = setup(&secure).await;
    let organization = victim["organization"]["organization_id"].as_str().unwrap();
    let victim_session = body(sign_in(&secure, PASSWORD).await).await;
    let victim_account = victim_session["identity"]["account"]["id"]
        .as_str()
        .unwrap();
    sqlx::query("INSERT INTO accounts (id, email, password_hash) SELECT $1, 'attacker@example.com', password_hash FROM accounts WHERE id = $2")
        .bind(Uuid::new_v4())
        .bind(Uuid::parse_str(victim_account).unwrap())
        .execute(&pools.admin).await.unwrap();
    let attacker_session = body(
        request(
            &secure,
            "POST",
            "/api/v1/native/session",
            json!({"email":"attacker@example.com", "password":PASSWORD}),
            &[],
        )
        .await,
    )
    .await;
    let victim_cookie = format!("__Host-fukulow_session={}", session_token(&victim_session));
    let planted_cookie = format!("fukulow_session={}", session_token(&attacker_session));
    let paths = [
        "/api/v1/me".to_owned(),
        format!("/api/v1/orgs/{organization}/me"),
    ];
    for cookies in [
        format!("{planted_cookie}; {victim_cookie}"),
        format!("{victim_cookie}; {planted_cookie}"),
    ] {
        for path in &paths {
            let response =
                request(&secure, "GET", path, Value::Null, &[("cookie", &cookies)]).await;
            assert_eq!(response.status(), StatusCode::OK);
            let identity = body(response).await;
            if path == "/api/v1/me" {
                assert_eq!(identity, victim_session["identity"]);
            } else {
                assert_eq!(identity, victim);
            }
        }
    }
    let http = router_with_cookie_security(&pools.app, false);
    for path in &paths {
        assert_eq!(
            request(
                &http,
                "GET",
                path,
                Value::Null,
                &[("cookie", &victim_cookie)]
            )
            .await
            .status(),
            StatusCode::UNAUTHORIZED
        );
    }
    // HTTP mode ignores the __Host- name even beside its configured cookie.
    let cookies = format!("{victim_cookie}; {planted_cookie}");
    let response = request(
        &http,
        "GET",
        "/api/v1/me",
        Value::Null,
        &[("cookie", &cookies)],
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body(response).await, attacker_session["identity"]);
}

#[fukulow_test::test]
async fn secure_sign_out_expires_legacy_cookie_without_accessing_sessions(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let app = router(&pools.app);
    setup(&app).await;
    let session = body(sign_in(&app, PASSWORD).await).await;
    let legacy = format!("fukulow_session={}", session_token(&session));
    let before: Value =
        sqlx::query_scalar("SELECT json_agg(s ORDER BY token_hash) FROM account_sessions s")
            .fetch_one(&pools.admin)
            .await
            .unwrap();
    let mut transaction = pools.admin.begin().await.unwrap();
    // Any session lookup or revocation would block behind this lock.
    sqlx::query("LOCK TABLE account_sessions IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *transaction)
        .await
        .unwrap();
    let response = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        request(
            &app,
            "DELETE",
            "/api/v1/session",
            Value::Null,
            &[("cookie", &legacy)],
        ),
    )
    .await
    .expect("legacy-only sign-out must not access account_sessions");
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let cookies: Vec<_> = response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .collect();
    assert_eq!(cookies.len(), 2);
    assert_eq!(
        cookies[0],
        "__Host-fukulow_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0; Secure"
    );
    assert_eq!(
        cookies[1],
        "fukulow_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0; Secure"
    );
    assert_eq!(
        body(response).await,
        json!({"error": "invalid credentials"})
    );
    transaction.rollback().await.unwrap();
    let after: Value =
        sqlx::query_scalar("SELECT json_agg(s ORDER BY token_hash) FROM account_sessions s")
            .fetch_one(&pools.admin)
            .await
            .unwrap();
    assert!(
        before == after,
        "legacy-only sign-out must preserve every session row"
    );
}

#[fukulow_test::test]
async fn web_and_native_contracts_cookie_migration_and_revocation(admin: PgPool) {
    let app_pool = TestPools::new(admin).await.app;
    setup(&router(&app_pool)).await;
    for secure in [false, true] {
        let app = router_with_cookie_security(&app_pool, secure);
        let input = json!({"email":"owner@example.com", "password":PASSWORD});
        let web = request(
            &app,
            "POST",
            "/api/v1/session",
            input.clone(),
            &[("user-agent", "NativeClient/1")],
        )
        .await;
        assert_eq!(web.status(), StatusCode::OK);
        assert_eq!(web.headers()[header::CACHE_CONTROL], "no-store");
        let cookies: Vec<_> = web
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .map(|c| c.to_str().unwrap().to_owned())
            .collect();
        assert_eq!(cookies.len(), if secure { 2 } else { 1 });
        let name = if secure {
            "__Host-fukulow_session"
        } else {
            "fukulow_session"
        };
        let cookie = &cookies[0];
        assert!(cookie.starts_with(&format!("{name}=")));
        for flag in ["HttpOnly", "SameSite=Strict", "Path=/", "Max-Age=2592000"] {
            assert!(cookie.contains(flag));
        }
        assert_eq!(cookie.contains("; Secure"), secure);
        assert!(!cookie.contains("Domain"));
        if secure {
            assert_eq!(
                cookies[1],
                "fukulow_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0; Secure"
            );
        }
        let web_body = body(web).await;
        assert_eq!(web_body.as_object().unwrap().len(), 3);
        assert_eq!(web_body["expires_in"], 2592000);
        assert!(web_body.get("token").is_none());
        let cookie = cookie_pair(cookie);
        let token = cookie_token(cookie);
        let bearer = bearer_value(token);
        assert_eq!(
            request(
                &app,
                "GET",
                "/api/v1/me",
                Value::Null,
                &[("cookie", cookie)]
            )
            .await
            .status(),
            200
        );
        if secure {
            // A valid token under the old name grants no Account or Organization authority.
            let legacy = format!("fukulow_session={token}");
            for path in [
                "/api/v1/me".to_owned(),
                format!(
                    "/api/v1/orgs/{}/me",
                    web_body["identity"]["organizations"][0]["organization_id"]
                        .as_str()
                        .unwrap()
                ),
            ] {
                assert_eq!(
                    request(&app, "GET", &path, Value::Null, &[("cookie", &legacy)])
                        .await
                        .status(),
                    401
                );
            }
        }
        let native = request(
            &app,
            "POST",
            "/api/v1/native/session",
            input.clone(),
            &[("user-agent", "Mozilla/5.0"), ("cookie", cookie)],
        )
        .await;
        assert_eq!(native.status(), 200);
        assert_eq!(native.headers()[header::CACHE_CONTROL], "no-store");
        assert!(!native.headers().contains_key(header::SET_COOKIE));
        let native = body(native).await;
        assert_eq!(native.as_object().unwrap().len(), 4);
        assert_eq!(native["identity"], web_body["identity"]);
        let native_bearer = bearer_value(session_token(&native));
        assert_eq!(
            request(
                &app,
                "GET",
                "/api/v1/me",
                Value::Null,
                &[("authorization", &native_bearer)]
            )
            .await
            .status(),
            200
        );
        let logout = request(
            &app,
            "DELETE",
            "/api/v1/session",
            Value::Null,
            &[("cookie", cookie)],
        )
        .await;
        assert_eq!(logout.status(), 204);
        let expired: Vec<_> = logout
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .map(|c| c.to_str().unwrap())
            .collect();
        assert!(expired[0].starts_with(&format!("{name}=;")));
        assert!(
            expired
                .iter()
                .all(|c| c.contains("Max-Age=0") && !c.contains("Domain"))
        );
        assert_eq!(expired.len(), if secure { 2 } else { 1 });
        assert_session_ended(&app, ("cookie", cookie)).await;
        assert_session_ended(&app, ("authorization", &bearer)).await;
        assert_eq!(
            request(
                &app,
                "GET",
                "/api/v1/me",
                Value::Null,
                &[("authorization", &native_bearer)]
            )
            .await
            .status(),
            200
        );
        assert_eq!(
            request(
                &app,
                "DELETE",
                "/api/v1/session",
                Value::Null,
                &[("authorization", &native_bearer)]
            )
            .await
            .status(),
            204
        );
        assert_session_ended(&app, ("authorization", &native_bearer)).await;
        for path in ["/api/v1/session", "/api/v1/native/session"] {
            let mut flagged = input.clone();
            flagged["native"] = json!(true);
            assert_eq!(
                request(&app, "POST", path, flagged, &[]).await.status(),
                400
            );
        }
    }
}
