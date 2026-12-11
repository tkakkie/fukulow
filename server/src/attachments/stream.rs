use super::{Removal, content::HEADER_BYTES};
use axum::body::{Body, Bytes, HttpBody};
use sha2::{Digest, Sha256};
use std::{
    future::Future,
    io,
    pin::Pin,
    task::{Context, Poll, ready},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, ReadBuf},
    sync::oneshot,
    time::Sleep,
};

pub(super) struct UploadReader {
    body: Body,
    remaining: u64,
    frame: Bytes,
    cancelled: oneshot::Receiver<()>,
    deadline: Pin<Box<Sleep>>,
    pub(super) prefix: Vec<u8>,
    pub(super) hash: Sha256,
    pub(super) failure: Option<Removal>,
}

impl UploadReader {
    pub(super) fn new(body: Body, length: u64, cancelled: oneshot::Receiver<()>) -> Self {
        Self {
            body,
            remaining: length,
            frame: Bytes::new(),
            cancelled,
            deadline: Box::pin(tokio::time::sleep(Duration::from_secs(120))),
            prefix: Vec::with_capacity(HEADER_BYTES.min(length as usize)),
            hash: Sha256::new(),
            failure: None,
        }
    }

    fn fail(&mut self, reason: Removal) -> Poll<io::Result<()>> {
        self.failure = Some(reason);
        Poll::Ready(Err(io::Error::other(reason.code())))
    }
}

impl AsyncRead for UploadReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        output: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if output.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }
        if Pin::new(&mut self.cancelled).poll(cx).is_ready() {
            return self.fail(Removal::InvalidBody);
        }
        if self.deadline.as_mut().poll(cx).is_ready() {
            return self.fail(Removal::Timeout);
        }
        // Cap frames handled in one poll even if a body produces only empty frames.
        for _ in 0..16 {
            if !self.frame.is_empty() {
                let length = self.frame.len().min(output.remaining());
                let bytes = self.frame.split_to(length);
                self.hash.update(&bytes);
                let prefix_len = bytes.len().min(HEADER_BYTES - self.prefix.len());
                self.prefix.extend_from_slice(&bytes[..prefix_len]);
                output.put_slice(&bytes);
                return Poll::Ready(Ok(()));
            }
            match ready!(Pin::new(&mut self.body).poll_frame(cx)) {
                Some(Ok(frame)) => {
                    if let Ok(data) = frame.into_data() {
                        let length = data.len() as u64;
                        if length > self.remaining {
                            return self.fail(Removal::InvalidBody);
                        }
                        self.remaining -= length;
                        self.frame = data;
                    }
                }
                Some(Err(_)) => return self.fail(Removal::InvalidBody),
                None if self.remaining == 0 => return Poll::Ready(Ok(())),
                None => return self.fail(Removal::InvalidBody),
            }
        }
        cx.waker().wake_by_ref();
        Poll::Pending
    }
}
