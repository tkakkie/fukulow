use std::{
    future::Future,
    sync::{Arc, OnceLock},
};

tokio::task_local! {
    static REJECTION: Arc<OnceLock<&'static str>>;
}

pub(crate) fn connection() -> Option<Arc<OnceLock<&'static str>>> {
    REJECTION.try_with(Arc::clone).ok()
}

pub(crate) async fn observe<T>(
    rejection: Arc<OnceLock<&'static str>>,
    work: impl Future<Output = T>,
) -> T {
    REJECTION.scope(rejection, work).await
}

pub(crate) fn refused(reason: &'static str) {
    let _ = REJECTION.try_with(|rejection| rejection.set(reason));
}
