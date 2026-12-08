use super::support::{PASSWORD, body, request, router, setup, sign_in};
use crate::test_support::TestPools;
use axum::http::{StatusCode, header};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

#[fukulow_test::test]
async fn sign_in_without_organization_uses_the_only_organization(admin: PgPool) {
    let app_pool = TestPools::new(admin).await.app;
    let app = router(&app_pool);
    let identity = setup(&app).await;
    let response = request(
        &app,
        "POST",
        "/api/v1/session",
        json!({"email":"Owner@Example.com","password":PASSWORD}),
        &[],
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let cookie = response.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    let session = body(response).await;
    assert_eq!(session["identity"]["account"]["email"], "owner@example.com");
    assert_eq!(
        session["identity"]["organizations"],
        json!([identity["organization"]])
    );
    assert!(session.get("token").is_none());
    let bearer = format!("Bearer {}", cookie.split_once('=').unwrap().1);
    for headers in [
        [("cookie", cookie.as_str())],
        [("authorization", bearer.as_str())],
    ] {
        let response = request(&app, "GET", "/api/v1/me", Value::Null, &headers).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(body(response).await, session["identity"]);
    }
    for invalid in [
        json!({"email":"unknown@example.com","password":PASSWORD}),
        json!({"email":"owner@example.com","password":"incorrect password"}),
    ] {
        let response = request(&app, "POST", "/api/v1/session", invalid, &[]).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(body(response).await, json!({"error":"invalid credentials"}));
    }
    let response = request(
        &app,
        "POST",
        "/api/v1/session",
        json!({"organization_id":null,"email":"owner@example.com","password":PASSWORD}),
        &[],
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

#[fukulow_test::test]
async fn sign_in_without_organization_rejects_an_unconfigured_instance(admin: PgPool) {
    let app_pool = TestPools::new(admin).await.app;
    let response = request(
        &router(&app_pool),
        "POST",
        "/api/v1/session",
        json!({"email": "owner@example.com", "password": PASSWORD}),
        &[],
    )
    .await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

const ARGON2_053_PHC: &str = "$argon2id$v=19$m=19456,t=2,p=1$MDEyMzQ1Njc4OWFiY2RlZg$gy5SuVm5Z7Vw7keB9se9p87QGcomaseB/S2U1OhTsM0";

#[fukulow_test::test]
async fn argon2_053_fixture_signs_in_and_rejects_wrong_password(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let app = router(&pools.app);
    let identity = setup(&app).await;
    let organization = identity["organization"]["organization_id"]
        .as_str()
        .unwrap();
    sqlx::query("UPDATE accounts SET password_hash = $1 WHERE id IN (SELECT account_id FROM users WHERE organization_id = $2)")
        .bind(ARGON2_053_PHC)
        .bind(organization.parse::<Uuid>().unwrap())
        .execute(&pools.admin)
        .await
        .unwrap();
    assert_eq!(
        sign_in(&app, organization, PASSWORD).await.status(),
        StatusCode::OK
    );
    let response = sign_in(&app, organization, "incorrect password").await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        body(response).await,
        json!({"error": "invalid credentials"})
    );
}

#[fukulow_test::test]
async fn new_password_hash_preserves_explicit_parameters_and_salt_length(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let identity = setup(&router(&pools.app)).await;
    let hash: String =
        sqlx::query_scalar("SELECT password_hash FROM accounts WHERE id IN (SELECT account_id FROM users WHERE organization_id = $1)")
            .bind(
                identity["organization"]["organization_id"]
                    .as_str()
                    .unwrap()
                    .parse::<Uuid>()
                    .unwrap(),
            )
            .fetch_one(&pools.admin)
            .await
            .unwrap();
    let fields: Vec<_> = hash.split('$').collect();
    assert_eq!(fields.len(), 6);
    assert_eq!(&fields[..4], &["", "argon2id", "v=19", "m=19456,t=2,p=1"]);
    // PHC uses unpadded base64: 16 salt bytes -> 22 chars; 32 output bytes -> 43.
    assert_eq!(fields[4].len(), 22);
    assert_eq!(fields[5].len(), 43);
    assert!(fields[4..].iter().all(|field| {
        field
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
    }));
}

// Independent SHA-256 fixture computed with Node's crypto module, not sha2.
const FIXED_CREDENTIAL: &str = "11111111-2222-4333-8444-555555555555.000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const FIXED_DIGEST: &str = "da36cd522069db7890f63fe6e69904762a6868b9b26b8533b81792b4eda34db0";

#[fukulow_test::test]
async fn fixed_session_fixture_authenticates_by_cookie_and_bearer(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let organization: Uuid = "11111111-2222-4333-8444-555555555555".parse().unwrap();
    let account = Uuid::new_v4();
    let user_id = Uuid::new_v4();
    sqlx::query("INSERT INTO organizations (organization_id,name) VALUES ($1,'Fixture')")
        .bind(organization)
        .execute(&pools.admin)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO accounts (id,email,password_hash) VALUES ($1,'fixture@example.com',$2)",
    )
    .bind(account)
    .bind(ARGON2_053_PHC)
    .execute(&pools.admin)
    .await
    .unwrap();
    sqlx::query("INSERT INTO users (organization_id,id,account_id,name,role) VALUES ($1,$2,$3,'Fixture','owner')").bind(organization).bind(user_id).bind(account).execute(&pools.admin).await.unwrap();
    sqlx::query(
        "INSERT INTO account_sessions (account_id,token_hash) VALUES ($1,decode($2,'hex'))",
    )
    .bind(account)
    .bind(FIXED_DIGEST)
    .execute(&pools.admin)
    .await
    .unwrap();
    let app = router(&pools.app);
    for (name, value) in [
        (
            "cookie",
            format!("__Host-fukulow_session={FIXED_CREDENTIAL}"),
        ),
        ("authorization", format!("Bearer {FIXED_CREDENTIAL}")),
    ] {
        let response = request(&app, "GET", "/api/v1/me", Value::Null, &[(name, &value)]).await;
        assert_eq!(response.status(), StatusCode::OK);
        let identity = body(response).await;
        assert_eq!(identity["account"]["id"], account.to_string());
        assert_eq!(
            identity["organizations"][0]["organization_id"],
            organization.to_string()
        );
    }
}

#[fukulow_test::test]
async fn issued_session_uses_32_random_bytes_and_hashes_full_credential(admin: PgPool) {
    let pools = TestPools::new(admin).await;
    let app = router(&pools.app);
    let identity = setup(&app).await;
    let organization = identity["organization"]["organization_id"]
        .as_str()
        .unwrap();
    let mut tokens = Vec::new();
    for _ in 0..2 {
        let response = sign_in(&app, organization, PASSWORD).await;
        assert_eq!(response.status(), StatusCode::OK);
        let session = body(response).await;
        let token = session["token"].as_str().unwrap();
        let secret = token;
        assert_eq!(secret.len(), 64);
        assert!(
            secret
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        );
        // PostgreSQL's SHA-256 is independent from the Rust implementation.
        let stored: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM account_sessions WHERE account_id IN (SELECT account_id FROM users WHERE organization_id = $1) AND token_hash = sha256(convert_to($2, 'UTF8')))")
            .bind(organization.parse::<Uuid>().unwrap()).bind(token).fetch_one(&pools.admin).await.unwrap();
        assert!(stored);
        tokens.push(token.to_owned());
    }
    assert_ne!(tokens[0], tokens[1]);
}
