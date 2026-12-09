use crate::auth::{Auth, Identity, Member, Organization, OrganizationCapabilities, Role};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, header},
    response::Response,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tower::ServiceExt;
use uuid::Uuid;

pub(crate) async fn org(pool: &sqlx::PgPool) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO organizations (organization_id,name) VALUES ($1,'Test')")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

pub(crate) async fn org_fn(pool: &sqlx::PgPool) -> Uuid {
    org(pool).await
}

pub(crate) async fn account(
    pool: &sqlx::PgPool,
    org: Uuid,
    role: Role,
) -> (Uuid, Uuid, String, String) {
    let id = Uuid::new_v4();
    let member = Uuid::new_v4();
    let email = format!("{id}@example.invalid");
    sqlx::query("INSERT INTO accounts (id,email,password_hash) VALUES ($1,$2,'unused')")
        .bind(id)
        .bind(&email)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO users (organization_id,id,account_id,name,role) VALUES ($1,$2,$3,'Test',$4)",
    )
    .bind(org)
    .bind(member)
    .bind(id)
    .bind(role)
    .execute(pool)
    .await
    .unwrap();
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    sqlx::query("INSERT INTO account_sessions (token_hash,account_id) VALUES ($1,$2)")
        .bind(Sha256::digest(token.as_bytes()).to_vec())
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    (id, member, email, token)
}
pub(crate) async fn req(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    input: Value,
) -> Response {
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        req = req.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    app.clone()
        .oneshot(req.body(Body::from(input.to_string())).unwrap())
        .await
        .unwrap()
}
pub(crate) async fn body(r: Response) -> Value {
    assert_eq!(r.headers()[header::CACHE_CONTROL], "no-store");
    serde_json::from_slice(&to_bytes(r.into_body(), 65536).await.unwrap()).unwrap()
}

pub(in crate::auth) fn captured_auth(
    org: Uuid,
    id: Uuid,
    account: Uuid,
    token: &str,
    role: Role,
) -> Auth {
    Auth {
        identity: Identity {
            organization: Organization {
                organization_id: org,
                name: "Test".into(),
                capabilities: OrganizationCapabilities::for_member(org, role),
            },
            member: Member {
                id,
                name: "Test".into(),
                role,
            },
        },
        account_id: account,
        membership_revision: 0,
        token_hash: Sha256::digest(token.as_bytes()).to_vec(),
    }
}
