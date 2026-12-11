use super::UploadLimits;
use crate::auth::{ApiError, ApiErrorDetail};
use axum::http::StatusCode;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use uuid::Uuid;

const WINDOW: Duration = Duration::from_secs(60);
const MAX_MEMBERS: usize = 4096;
type Member = (Uuid, Uuid);

#[derive(Default)]
pub(super) struct Admission {
    process: Counter,
    members: HashMap<Member, Counter>,
}

#[derive(Default)]
struct Counter {
    active: u32,
    window: Option<(Instant, u32)>,
}

impl Counter {
    fn check(&self, now: Instant, concurrency: u32, rate: u32) -> Result<(), Duration> {
        if let Some((start, count)) = self.window
            && count >= rate
            && let Some(remaining) = WINDOW.checked_sub(now.duration_since(start))
            && !remaining.is_zero()
        {
            return Err(remaining);
        }
        if self.active >= concurrency {
            return Err(Duration::from_secs(1));
        }
        Ok(())
    }

    fn admit(&mut self, now: Instant) {
        let window = self.window.get_or_insert((now, 0));
        if now.duration_since(window.0) >= WINDOW {
            *window = (now, 0);
        }
        window.1 += 1;
        self.active += 1;
    }
}

pub(super) struct Permit {
    state: Arc<Mutex<Admission>>,
    member: Member,
}

impl Permit {
    pub(super) fn acquire(
        state: &Arc<Mutex<Admission>>,
        member: Member,
        limits: UploadLimits,
    ) -> Result<Self, ApiError> {
        let now = Instant::now();
        let mut admission = state.lock().map_err(|_| ApiError::internal())?;
        admission
            .process
            .check(now, limits.process_concurrent, limits.process_per_minute)
            .map_err(throttled)?;
        if admission.members.len() == MAX_MEMBERS && !admission.members.contains_key(&member) {
            admission.members.retain(|_, counter| {
                counter.active != 0
                    || counter
                        .window
                        .is_some_and(|(start, _)| now.duration_since(start) < WINDOW)
            });
            if admission.members.len() == MAX_MEMBERS {
                return Err(throttled(WINDOW));
            }
        }
        let counter = admission.members.entry(member).or_default();
        counter
            .check(now, limits.member_concurrent, limits.member_per_minute)
            .map_err(throttled)?;
        counter.admit(now);
        admission.process.admit(now);
        Ok(Self {
            state: state.clone(),
            member,
        })
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        if let Ok(mut admission) = self.state.lock() {
            admission.process.active -= 1;
            if let Some(member) = admission.members.get_mut(&self.member) {
                member.active -= 1;
            }
        }
    }
}

fn throttled(retry: Duration) -> ApiError {
    ApiError(
        StatusCode::TOO_MANY_REQUESTS,
        "upload_limit",
        Some(ApiErrorDetail::RetryAfter(retry)),
    )
}
