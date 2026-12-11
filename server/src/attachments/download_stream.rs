use std::io;

use axum::body::{Body, Bytes};
use futures_util::stream;
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    sync::mpsc,
    time::{Instant, timeout_at},
};

use super::download_admission::Permit;

const CHUNK_BYTES: u64 = 32 * 1024;

pub(super) fn body(
    mut reader: impl AsyncRead + Unpin + Send + 'static,
    length: u64,
    deadline: Instant,
    permit: Permit,
) -> Body {
    let (sender, receiver) = mpsc::channel(1);
    tokio::spawn(async move {
        let _permit = permit;
        let transfer = async {
            let mut remaining = length;
            while remaining > 0 {
                let Ok(slot) = sender.reserve().await else {
                    return;
                };
                let mut chunk = vec![0; remaining.min(CHUNK_BYTES) as usize];
                match reader.read(&mut chunk).await {
                    Ok(count) if count > 0 => {
                        chunk.truncate(count);
                        remaining -= count as u64;
                        slot.send(Ok(Bytes::from(chunk)));
                    }
                    result => {
                        tracing::warn!(target: "fukulow", event = "attachment_download_read_failed");
                        slot.send(Err(result.err().unwrap_or_else(|| {
                            io::Error::new(io::ErrorKind::UnexpectedEof, "attachment truncated")
                        })));
                        return;
                    }
                }
            }
            // Keep the permit until the HTTP body accepts the last chunk or is dropped.
            sender.closed().await;
        };
        let _ = timeout_at(deadline, async {
            tokio::select! {
                _ = sender.closed() => {}
                _ = transfer => {}
            }
        })
        .await;
    });
    Body::from_stream(stream::unfold(
        (receiver, length),
        move |(mut receiver, remaining)| async move {
            if remaining == 0 {
                return None;
            }
            let chunk = if Instant::now() >= deadline {
                Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "attachment download deadline",
                ))
            } else {
                receiver.recv().await.unwrap_or_else(|| {
                    Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "attachment download interrupted",
                    ))
                })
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attachments::{DownloadLimits, download_admission::Admission};
    use axum::body::to_bytes;
    use std::{
        sync::{Arc, Mutex},
        time::Duration,
    };
    use uuid::Uuid;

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
        let output = body(&[4; 32][..], 32, deadline, permit);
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
        let output = body(
            &[4][..],
            32,
            Instant::now() + Duration::from_secs(1),
            permit,
        );
        assert!(to_bytes(output, 32).await.is_err());
        tokio::task::yield_now().await;
        assert!(Permit::acquire(&admission, member, limits).is_ok());
    }
}
