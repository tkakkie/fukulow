mod frame;
mod notification;
mod publication;
mod registry;

use super::admission::Admission;
use super::failure::Failures;
use crate::channels;
use notification::{MAX_PENDING_NOTIFICATIONS, OrganizationReservations};
use registry::ChannelRegistry;
use std::sync::{Arc, OnceLock};
#[cfg(test)]
use std::{collections::HashSet, sync::Mutex};
use tokio::sync::Semaphore;
#[cfg(test)]
use uuid::Uuid;

pub(crate) use frame::LiveMessage;
pub(crate) use notification::MAX_IN_FLIGHT_NOTIFICATIONS;
pub(super) use notification::Notification;
#[cfg(test)]
pub(crate) use notification::{MAX_ORGANIZATION_NOTIFICATIONS, NOTIFICATION_TIMEOUT};
#[cfg(test)]
pub(crate) use publication::pause_publication;
pub(crate) use registry::{LIVE_QUEUE_CAPACITY, LiveQueue};

/// Process-local fan-out of canonical committed messages, with one shared payload per send.
/// Use exactly one Delivery and its clones per application pool; admission is sized
/// once from that pool on first use.
#[derive(Clone)]
pub struct Delivery {
    pub channel_access: channels::AccessChanges,
    pub(crate) work: crate::shutdown::Work,
    recipients: ChannelRegistry,
    notifications: Arc<Semaphore>,
    pending_notifications: Arc<Semaphore>,
    organization_notifications: OrganizationReservations,
    admission: Arc<OnceLock<Arc<Admission>>>,
    failures: Failures,
    pub(super) send_limiter: super::limiter::SendLimiter,
    pub(super) send_preparation: super::send::preparation::Preparation,
    #[cfg(test)]
    pub(crate) live_refills: Arc<std::sync::atomic::AtomicUsize>,
    #[cfg(test)]
    pub(crate) message_serializations: Arc<std::sync::atomic::AtomicUsize>,
    #[cfg(test)]
    tasks: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>>,
    #[cfg(test)]
    held_notification_timeouts: Arc<Mutex<HashSet<Uuid>>>,
}

impl Delivery {
    /// Delivery with an operator-configured send limit (`docs/decisions/messages.md`).
    pub fn with_send_limit(limit: super::SendLimit) -> Self {
        Self {
            send_limiter: super::limiter::SendLimiter::new(limit),
            ..Self::default()
        }
    }
}

impl Default for Delivery {
    fn default() -> Self {
        Self {
            channel_access: Default::default(),
            work: Default::default(),
            recipients: Default::default(),
            notifications: Arc::new(Semaphore::new(MAX_IN_FLIGHT_NOTIFICATIONS)),
            pending_notifications: Arc::new(Semaphore::new(MAX_PENDING_NOTIFICATIONS)),
            organization_notifications: Default::default(),
            admission: Default::default(),
            failures: Default::default(),
            send_limiter: Default::default(),
            send_preparation: Default::default(),
            #[cfg(test)]
            live_refills: Default::default(),
            #[cfg(test)]
            message_serializations: Default::default(),
            #[cfg(test)]
            tasks: Default::default(),
            #[cfg(test)]
            held_notification_timeouts: Default::default(),
        }
    }
}

impl Delivery {
    pub async fn drained(&self) {
        self.work.drained().await;
    }

    #[cfg(test)]
    pub(crate) fn failure_wait_polls(&self, organization: Uuid, channel: Uuid) -> usize {
        self.failures.wait_polls((organization, channel))
    }

    // Exactly one Delivery (and its clones) belongs to one application pool.
    // Lazily size its shared budget from that pool, including in small test pools.
    pub(super) fn admission(&self, pool: &sqlx::PgPool) -> &Arc<Admission> {
        self.admission
            .get_or_init(|| Admission::new(pool.options().get_max_connections()))
    }

    #[cfg(test)]
    pub(crate) fn record_watermark_caller(
        &self,
        pool: &sqlx::PgPool,
        organization: Uuid,
        channel: Uuid,
        caller: &'static str,
    ) {
        self.admission(pool)
            .record_watermark_event(organization, channel, caller);
    }

    #[cfg(test)]
    pub(crate) fn take_watermark_events(
        &self,
        pool: &sqlx::PgPool,
    ) -> Vec<(Uuid, Uuid, &'static str)> {
        self.admission(pool).take_watermark_events()
    }

    #[cfg(test)]
    pub(crate) fn hold_watermark_admission_timeouts(&self, pool: &sqlx::PgPool) {
        self.admission(pool).hold_watermark_timeouts();
    }

    #[cfg(test)]
    pub(crate) async fn hold_watermark_permit(
        &self,
        pool: &sqlx::PgPool,
        organization: Uuid,
        channel: Uuid,
    ) -> impl Drop {
        self.admission(pool)
            .acquire(
                organization,
                channel,
                Some(crate::messages::WatermarkCaller::Projection),
            )
            .await
            .unwrap()
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod registry_tests;
