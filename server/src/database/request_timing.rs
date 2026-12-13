use std::{
    cell::Cell,
    sync::atomic::{AtomicBool, Ordering::Relaxed},
    time::{Duration, Instant},
};
use uuid::Uuid;

static ENABLED: AtomicBool = AtomicBool::new(false);

pub(crate) fn enable_checkout_timing() {
    ENABLED.store(true, Relaxed);
}

#[derive(Clone, Copy, Default)]
pub(crate) struct CheckoutTiming {
    pub(crate) wait: Duration,
    pub(crate) count: u64,
    pub(crate) hold: Duration,
}

tokio::task_local! {
    static REQUEST: (Uuid, Cell<CheckoutTiming>);
}

pub(crate) async fn measure_checkouts<T>(
    request_id: Uuid,
    response: impl Future<Output = T>,
) -> (T, CheckoutTiming) {
    let timings = Cell::default();
    // Spawned tasks do not inherit this scope, and work polled after the response falls outside it.
    REQUEST
        .scope((request_id, timings), async {
            let response = response.await;
            (response, REQUEST.with(|(_, timings)| timings.get()))
        })
        .await
}

fn record_wait(elapsed: impl FnOnce() -> Duration, checked_out: bool) -> Option<Uuid> {
    if !ENABLED.load(Relaxed) {
        return None;
    }
    REQUEST
        .try_with(|(request_id, timings)| {
            let mut timing = timings.get();
            timing.wait = timing.wait.saturating_add(elapsed());
            timing.count = timing.count.saturating_add(u64::from(checked_out));
            timings.set(timing);
            *request_id
        })
        .ok()
}

pub(super) struct WaitTiming(Option<Instant>);

impl WaitTiming {
    pub(super) fn start() -> Self {
        Self(ENABLED.load(Relaxed).then(Instant::now))
    }

    pub(super) fn complete(mut self, checked_out: bool) -> Option<HoldTiming> {
        let started = self.0.take()?;
        let request_id = record_wait(|| started.elapsed(), checked_out)?;
        checked_out.then(|| HoldTiming::start(request_id))
    }
}

impl Drop for WaitTiming {
    fn drop(&mut self) {
        if let Some(started) = self.0.take() {
            record_wait(|| started.elapsed(), false);
        }
    }
}

pub(super) struct HoldTiming {
    request_id: Uuid,
    started: Instant,
}

impl HoldTiming {
    fn start(request_id: Uuid) -> Self {
        Self {
            request_id,
            started: Instant::now(),
        }
    }
}

impl Drop for HoldTiming {
    fn drop(&mut self) {
        let _ = REQUEST.try_with(|(request_id, timings)| {
            if *request_id == self.request_id {
                let mut timing = timings.get();
                timing.hold = timing.hold.saturating_add(self.started.elapsed());
                timings.set(timing);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn checkout_timing_stays_with_the_request_that_acquired_it() {
        enable_checkout_timing();
        let elapsed = Duration::from_millis(1);
        let (late_hold, first) = measure_checkouts(Uuid::new_v4(), async {
            assert!(
                tokio::spawn(async move { record_wait(|| elapsed, true) })
                    .await
                    .unwrap()
                    .is_none()
            );
            let request_id = record_wait(|| elapsed, true).unwrap();
            record_wait(|| elapsed, false);
            HoldTiming::start(request_id)
        })
        .await;
        assert_eq!(first.count, 1);
        assert_eq!(first.wait, elapsed * 2);
        assert_eq!(first.hold, Duration::ZERO);

        let ((), second) = measure_checkouts(Uuid::new_v4(), async { drop(late_hold) }).await;
        assert_eq!(second.hold, Duration::ZERO);
    }
}
