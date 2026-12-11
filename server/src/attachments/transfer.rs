use super::{
    Intent, Removal, Uploads,
    admission::Permit,
    content, storage_failure,
    stream::UploadReader,
    sweep,
    uploads::{self, Start, UploadedAttachment},
};
use crate::{
    auth::{ApiError, Auth},
    blobs::BlobStore,
};
use axum::body::Body;
use sha2::Digest;
use sqlx::PgPool;
use tokio::sync::oneshot;

impl Uploads {
    pub(super) async fn upload(
        self,
        pool: PgPool,
        auth: Auth,
        intent: Intent,
        body: Body,
    ) -> Result<UploadedAttachment, ApiError> {
        let permit = Permit::acquire(&self.admission, (intent.org, intent.uploader), self.limits)?;
        let work = self.work.enter();
        // Keep DB outcomes and an in-flight filesystem publication owned even
        // when HTTP cancels the handler. The stream still observes that cancellation.
        let (_client, cancelled) = oneshot::channel();
        tokio::spawn(async move {
            let _permit = permit;
            let _work = work;
            self.transfer(&pool, &auth, &intent, body, cancelled).await
        })
        .await?
    }

    async fn transfer(
        &self,
        pool: &PgPool,
        auth: &Auth,
        intent: &Intent,
        body: Body,
        cancelled: oneshot::Receiver<()>,
    ) -> Result<UploadedAttachment, ApiError> {
        let (id, _lock) = match uploads::begin(pool, auth, intent, &self.store, self.limits).await?
        {
            Start::Replay(stored) => return Ok(stored),
            Start::Write(id, lock) => (id, lock),
        };
        let key = intent.key(id);
        let mut reader = UploadReader::new(body, intent.length as u64, cancelled);
        match self.store.put(key, &mut reader).await {
            Ok(()) => {
                let image = content::detect(&reader.prefix, intent.length as u64);
                if let Err(error) =
                    uploads::finish(pool, key, reader.hash.finalize().into(), image).await
                {
                    // A lost COMMIT reply may have left a ready Attachment. Only an
                    // uploading row can be marked for this failure cleanup.
                    let reason = if error.0 == axum::http::StatusCode::NOT_FOUND {
                        Removal::Expired
                    } else {
                        Removal::StorageError
                    };
                    if sweep::remove(self, pool, key, reason).await.is_err() {
                        tracing::warn!(target: "fukulow", event = "attachment_cleanup_deferred");
                    }
                    return Err(error);
                }
                Ok(UploadedAttachment::new(id, intent, image))
            }
            Err(error) => {
                let reason = reader.failure.unwrap_or_else(|| {
                    storage_failure(error);
                    Removal::StorageError
                });
                sweep::remove(self, pool, key, reason).await?;
                Err(reason.error_for())
            }
        }
    }
}
