use std::{
    collections::{HashMap, hash_map::Entry},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::http::StatusCode;
use uuid::Uuid;

use super::DownloadLimits;
use crate::auth::{ApiError, ApiErrorDetail};

type MemberKey = (Uuid, Uuid);

#[derive(Default)]
pub(super) struct Admission {
    members: HashMap<MemberKey, u32>,
    active: u32,
}

pub(super) struct Permit {
    admission: Arc<Mutex<Admission>>,
    member: MemberKey,
}

impl Permit {
    pub(super) fn acquire(
        admission: &Arc<Mutex<Admission>>,
        member: MemberKey,
        limits: DownloadLimits,
    ) -> Result<Self, ApiError> {
        let mut counts = admission
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if counts.active >= limits.process_concurrent
            || counts.members.get(&member).copied().unwrap_or(0) >= limits.member_concurrent
        {
            return Err(ApiError(
                StatusCode::TOO_MANY_REQUESTS,
                "download_capacity",
                Some(ApiErrorDetail::RetryAfter(Duration::from_secs(1))),
            ));
        }
        counts.active += 1;
        *counts.members.entry(member).or_default() += 1;
        Ok(Self {
            admission: Arc::clone(admission),
            member,
        })
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        let mut counts = self
            .admission
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        counts.active -= 1;
        if let Entry::Occupied(mut entry) = counts.members.entry(self.member) {
            *entry.get_mut() -= 1;
            if *entry.get() == 0 {
                entry.remove();
            }
        }
    }
}
