mod denials;
mod download;
mod expiry;
mod finish;
mod transfer;

use super::{UploadLimits, Uploads};
use crate::{
    AppState,
    blobs::{BlobKey, fs::FsBlobStore},
    channels::tests::{member, organization},
    test_support::{TestPools, http::body},
};
use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode, header},
    response::Response,
};
use sqlx::PgPool;
use std::{os::unix::fs::DirBuilderExt, path::PathBuf, time::Duration};
use tower::ServiceExt;
use uuid::Uuid;

struct Directory(PathBuf);

impl Drop for Directory {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}

struct Fixture {
    app: Router,
    pools: TestPools,
    uploads: Uploads,
    org: Uuid,
    owner: Uuid,
    token: String,
    channel: Uuid,
    directory: Directory,
}

impl Fixture {
    async fn new(pool: PgPool, limits: UploadLimits) -> Self {
        let pools = TestPools::new(pool).await;
        let org = organization(&pools.admin).await;
        let owner = Uuid::new_v4();
        let token = member(&pools.admin, org, owner, "owner").await;
        let channel = channel(&pools.admin, org, "public", "general").await;
        let directory =
            Directory(std::env::temp_dir().join(format!("fukulow-upload-{}", Uuid::new_v4())));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&directory.0)
            .unwrap();
        let uploads = Uploads::new(FsBlobStore::new(directory.0.clone()).await.unwrap(), limits);
        let mut state = AppState::for_test(pools.app.clone()).await;
        state.attachment_uploads = Some(uploads.clone());
        let app = crate::app(state, Default::default());
        Self {
            app,
            pools,
            uploads,
            org,
            owner,
            token,
            channel,
            directory,
        }
    }

    fn request(&self, client: Uuid, length: usize, body: Body) -> Request<Body> {
        request(
            self.org,
            self.channel,
            client,
            Some(&self.token),
            Some(length),
            body,
        )
    }

    async fn call(&self, request: Request<Body>) -> Response {
        self.app.clone().oneshot(request).await.unwrap()
    }

    async fn balance(&self) -> (i64, i64, i64) {
        sqlx::query_as(
            "SELECT COALESCE(reserved_bytes, 0), COALESCE(used_bytes, 0), spent
               FROM public.attachment_usage LEFT JOIN public.attachment_quotas ON organization_id = $1
              WHERE counter = 'storage'"
        )
        .bind(self.org).fetch_one(&self.pools.admin).await.unwrap()
    }

    async fn attachment_count(&self) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM attachments WHERE organization_id = $1")
            .bind(self.org)
            .fetch_one(&self.pools.admin)
            .await
            .unwrap()
    }

    async fn assert_abandoned(&self, client: Uuid, reason: &str) -> Uuid {
        let (id, state, expires_at_ms, result): (Uuid, String, Option<i64>, Option<String>) =
            sqlx::query_as(
                "SELECT id, state, expires_at_ms, cleanup_result FROM attachments
                  WHERE organization_id = $1 AND client_upload_id = $2",
            )
            .bind(self.org)
            .bind(client)
            .fetch_one(&self.pools.admin)
            .await
            .unwrap();
        assert_eq!(state, "abandoned");
        assert_eq!(expires_at_ms, None);
        assert_eq!(result.as_deref(), Some(reason));
        assert!(!self.object(id).exists());
        id
    }

    fn key(&self, id: Uuid) -> BlobKey {
        BlobKey {
            organization_id: self.org,
            attachment_id: id,
        }
    }

    fn object(&self, id: Uuid) -> PathBuf {
        self.directory.0.join(format!("{}-{id}", self.org))
    }

    async fn wait_uploading(&self, client: Uuid) -> Uuid {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let id: Option<Uuid> = sqlx::query_scalar(
                    "SELECT id FROM attachments WHERE organization_id=$1 AND client_upload_id=$2 AND state='uploading'"
                ).bind(self.org).bind(client).fetch_optional(&self.pools.admin).await.unwrap();
                if let Some(id) = id {
                    return id;
                }
                tokio::task::yield_now().await;
            }
        }).await.unwrap()
    }

    async fn expire(&self, id: Uuid, ms: i64) {
        sqlx::query("UPDATE attachments SET expires_at_ms=$3 WHERE organization_id=$1 AND id=$2")
            .bind(self.org)
            .bind(id)
            .bind(ms)
            .execute(&self.pools.admin)
            .await
            .unwrap();
    }
}

async fn channel(pool: &PgPool, org: Uuid, visibility: &str, name: &str) -> Uuid {
    sqlx::query_scalar(
        "INSERT INTO channels (organization_id, id, name, visibility)
         VALUES ($1, gen_random_uuid(), $2, $3) RETURNING id",
    )
    .bind(org)
    .bind(name)
    .bind(visibility)
    .fetch_one(pool)
    .await
    .unwrap()
}

fn request(
    org: Uuid,
    channel: Uuid,
    client: Uuid,
    token: Option<&str>,
    length: Option<usize>,
    body: Body,
) -> Request<Body> {
    let mut request = Request::put(format!(
        "/api/v1/orgs/{org}/channels/{channel}/attachments/{client}"
    ))
    .header("x-attachment-filename", "%E6%B7%BB%E4%BB%98.txt")
    .header(header::CONTENT_TYPE, "image/jpeg");
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    if let Some(length) = length {
        request = request.header(header::CONTENT_LENGTH, length);
    }
    request.body(body).unwrap()
}

async fn denial(response: Response, status: StatusCode, error: &str) {
    assert_eq!(response.status(), status);
    assert_eq!(body(response).await, serde_json::json!({ "error": error }));
}
