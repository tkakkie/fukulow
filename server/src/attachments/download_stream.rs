use std::io;

use axum::body::{Body, Bytes};
use futures_util::stream;
use tokio::{
    fs::File,
    io::{AsyncRead, AsyncReadExt},
    sync::mpsc,
    time::{Instant, timeout_at},
};

use super::download_admission::Permit;

const CHUNK_BYTES: u64 = 32 * 1024;

pub(super) fn body(reader: File, length: u64, deadline: Instant, permit: Permit) -> Body {
    body_with_reader(reader, length, deadline, permit, File::into_std)
}

fn body_with_reader<R, F>(
    mut reader: R,
    length: u64,
    deadline: Instant,
    permit: Permit,
    finish: impl FnOnce(R) -> F + Send + 'static,
) -> Body
where
    R: AsyncRead + Unpin + Send + 'static,
    F: Future + Send,
{
    let (sender, receiver) = mpsc::channel(1);
    tokio::spawn(async move {
        let _permit = permit;
        produce(&mut reader, length, deadline, sender).await;
        // Dropping a Tokio File read future does not cancel its blocking job.
        // File::into_std waits for that job before releasing the permit.
        finish(reader).await;
    });
    Body::from_stream(stream::unfold(
        (receiver, length),
        move |(mut receiver, remaining)| async move {
            if remaining == 0 {
                return None;
            }
            let chunk = match timeout_at(deadline, receiver.recv()).await {
                Ok(Some(chunk)) if Instant::now() < deadline => chunk,
                _ => Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "attachment download deadline",
                )),
            };
            let remaining = chunk
                .as_ref()
                .map_or(0, |bytes| remaining - bytes.len() as u64);
            if remaining == 0 {
                receiver.close();
            }
            Some((chunk, (receiver, remaining)))
        },
    ))
}

async fn produce(
    reader: &mut (impl AsyncRead + Unpin),
    mut remaining: u64,
    deadline: Instant,
    sender: mpsc::Sender<io::Result<Bytes>>,
) {
    while remaining > 0 {
        let Ok(Ok(slot)) = timeout_at(deadline, sender.reserve()).await else {
            return;
        };
        if Instant::now() >= deadline {
            return;
        }
        let mut chunk = vec![0; remaining.min(CHUNK_BYTES) as usize];
        let result = tokio::select! {
            biased;
            _ = sender.closed() => return,
            result = timeout_at(deadline, reader.read(&mut chunk)) => result,
        };
        match result {
            Ok(Ok(count)) if count > 0 => {
                chunk.truncate(count);
                remaining -= count as u64;
                slot.send(Ok(Bytes::from(chunk)));
            }
            Ok(result) => {
                tracing::warn!(target: "fukulow", event = "attachment_download_read_failed");
                slot.send(Err(result.err().unwrap_or_else(|| {
                    io::Error::new(io::ErrorKind::UnexpectedEof, "attachment truncated")
                })));
                return;
            }
            Err(_) => return,
        }
    }
    // Keep the permit until the HTTP body accepts the last chunk or is dropped.
    let _ = timeout_at(deadline, sender.closed()).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attachments::{DownloadLimits, download_admission::Admission};
    use axum::body::to_bytes;
    use std::{
        future::ready,
        pin::Pin,
        sync::{Arc, Mutex},
        task::{Context, Poll},
        time::Duration,
    };
    use tokio::{io::ReadBuf, sync::oneshot};
    use uuid::Uuid;

    struct PendingReader(Option<oneshot::Sender<()>>);

    impl AsyncRead for PendingReader {
        fn poll_read(
            mut self: Pin<&mut Self>,
            _: &mut Context<'_>,
            _: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            if let Some(started) = self.0.take() {
                started.send(()).unwrap();
            }
            Poll::Pending
        }
    }

    #[tokio::test(start_paused = true)]
    async fn pending_read_releases_slot_at_deadline() {
        let admission = Arc::new(Mutex::new(Admission::default()));
        let limits = DownloadLimits {
            process_concurrent: 1,
            ..Default::default()
        };
        let member = (Uuid::nil(), Uuid::nil());
        let permit = Permit::acquire(&admission, member, limits).unwrap();
        let deadline = Instant::now() + Duration::from_secs(1);
        let (started, waiting) = oneshot::channel();
        let output = body_with_reader(PendingReader(Some(started)), 32, deadline, permit, ready);
        waiting.await.unwrap();
        assert!(Permit::acquire(&admission, member, limits).is_err());
        tokio::time::sleep_until(deadline + Duration::from_millis(1)).await;
        assert!(Permit::acquire(&admission, member, limits).is_ok());
        assert!(to_bytes(output, 32).await.is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn disconnected_read_releases_slot_after_filesystem_cleanup() {
        let admission = Arc::new(Mutex::new(Admission::default()));
        let limits = DownloadLimits {
            process_concurrent: 1,
            ..Default::default()
        };
        let member = (Uuid::nil(), Uuid::nil());
        let permit = Permit::acquire(&admission, member, limits).unwrap();
        let deadline = Instant::now() + Duration::from_secs(60);
        let (started, waiting) = oneshot::channel();
        let (finishing, cleanup_started) = oneshot::channel();
        let (finished, cleanup_done) = oneshot::channel();
        let output = body_with_reader(
            PendingReader(Some(started)),
            32,
            deadline,
            permit,
            move |_| async move {
                finishing.send(()).unwrap();
                cleanup_done.await.unwrap();
            },
        );
        waiting.await.unwrap();
        drop(output);
        timeout_at(deadline, cleanup_started)
            .await
            .unwrap()
            .unwrap();
        assert!(Permit::acquire(&admission, member, limits).is_err());
        finished.send(()).unwrap();
        tokio::task::yield_now().await;
        assert!(Instant::now() < deadline);
        assert!(Permit::acquire(&admission, member, limits).is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn download_deadline_releases_an_unpolled_body() {
        let admission = Arc::new(Mutex::new(Admission::default()));
        let limits = DownloadLimits {
            process_concurrent: 1,
            ..Default::default()
        };
        let member = (Uuid::nil(), Uuid::nil());
        let permit = Permit::acquire(&admission, member, limits).unwrap();
        let deadline = Instant::now() + Duration::from_secs(1);
        let output = body_with_reader(&[4; 32][..], 32, deadline, permit, ready);
        tokio::task::yield_now().await;
        assert!(Permit::acquire(&admission, member, limits).is_err());
        tokio::time::sleep_until(deadline + Duration::from_millis(1)).await;
        assert!(Permit::acquire(&admission, member, limits).is_ok());
        assert!(to_bytes(output, 32).await.is_err());
    }

    #[tokio::test]
    async fn download_read_failure_releases_permit_and_never_sends_a_short_success() {
        let admission = Arc::new(Mutex::new(Admission::default()));
        let limits = DownloadLimits {
            process_concurrent: 1,
            ..Default::default()
        };
        let member = (Uuid::nil(), Uuid::nil());
        let permit = Permit::acquire(&admission, member, limits).unwrap();
        let output = body_with_reader(
            &[4][..],
            32,
            Instant::now() + Duration::from_secs(1),
            permit,
            ready,
        );
        assert!(to_bytes(output, 32).await.is_err());
        tokio::task::yield_now().await;
        assert!(Permit::acquire(&admission, member, limits).is_ok());
    }
}
