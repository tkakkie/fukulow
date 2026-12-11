mod frame;
mod notification;
mod publication;
mod registry;

use super::admission::{Admission, SendWaiter};
use super::failure::Failures;
use super::fifo::Dispatcher;
use crate::channels;
use notification::{MAX_PENDING_NOTIFICATIONS, OrganizationReservations};
use registry::ChannelRegistry;
use std::sync::Arc;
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
/// Use one Delivery and its clones per application pool split.
#[derive(Clone)]
pub struct Delivery {
    pub channel_access: channels::AccessChanges,
    pub(crate) work: crate::shutdown::Work,
    recipients: ChannelRegistry,
    notifications: Arc<Semaphore>,
    pending_notifications: Arc<Semaphore>,
    organization_notifications: OrganizationReservations,
    admission: Arc<Admission>,
    send_fifo: Option<Arc<Dispatcher>>,
    failures: Failures,
    pub(super) reaction_limiter: super::limiter::ReactionLimiter,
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
    pub(crate) fn new(
        send_admitted: sqlx::PgPool,
        watermark: usize,
        limit: super::SendLimit,
    ) -> Self {
        let admission = Admission::new(send_admitted, watermark);
        Self::with_admission(admission, limit)
    }

    pub fn set_reaction_limit(&mut self, limit: super::ReactionLimit) {
        self.reaction_limiter = super::limiter::ReactionLimiter::new(limit);
    }

    pub fn enable_send_fifo(&mut self) {
        self.send_fifo.get_or_insert_with(Default::default);
    }

    pub(super) fn send_dispatcher(&self) -> Option<&Arc<Dispatcher>> {
        self.send_fifo.as_ref()
    }

    pub fn spawn_send_fifo_sampler(&self) -> Option<tokio::task::JoinHandle<()>> {
        self.send_fifo
            .as_ref()
            .map(|fifo| tokio::spawn(fifo.clone().report_periodically()))
    }

    pub(super) fn handoff_writer(&self, waiter: &mut SendWaiter) -> crate::shutdown::Guard {
        let work = self.work.enter();
        if let Some(fifo) = &self.send_fifo {
            waiter.enqueue(fifo);
        }
        work
    }

    #[cfg(test)]
    pub(crate) fn test_send_limiter(&self) -> &super::limiter::SendLimiter {
        &self.send_limiter
    }

    #[cfg(test)]
    pub(crate) fn fifo_depth(&self) -> usize {
        self.send_fifo.as_ref().unwrap().depth()
    }

    fn with_admission(admission: Arc<Admission>, limit: super::SendLimit) -> Self {
        Self {
            channel_access: Default::default(),
            work: Default::default(),
            recipients: Default::default(),
            notifications: Arc::new(Semaphore::new(MAX_IN_FLIGHT_NOTIFICATIONS)),
            pending_notifications: Arc::new(Semaphore::new(MAX_PENDING_NOTIFICATIONS)),
            organization_notifications: Default::default(),
            admission,
            send_fifo: None,
            failures: Default::default(),
            reaction_limiter: super::limiter::ReactionLimiter::new(Default::default()),
            send_limiter: super::limiter::SendLimiter::new(limit),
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

#[cfg(test)]
impl Default for Delivery {
    fn default() -> Self {
        Self::with_admission(Admission::for_test(4, 8), Default::default())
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

    pub(super) fn admission(&self) -> &Arc<Admission> {
        &self.admission
    }

    pub(crate) async fn close_admitted_pool(&self) {
        self.admission.close_admitted_pool().await;
    }

    #[cfg(test)]
    pub(crate) fn set_send_limit(&mut self, limit: super::SendLimit) {
        self.send_limiter = super::limiter::SendLimiter::new(limit);
    }

    #[cfg(test)]
    pub(crate) fn record_watermark_caller(
        &self,
        organization: Uuid,
        channel: Uuid,
        caller: &'static str,
    ) {
        self.admission()
            .record_watermark_event(organization, channel, caller);
    }

    #[cfg(test)]
    pub(crate) fn take_watermark_events(&self) -> Vec<(Uuid, Uuid, &'static str)> {
        self.admission().take_watermark_events()
    }

    #[cfg(test)]
    pub(crate) fn hold_watermark_admission_timeouts(&self) {
        self.admission().hold_watermark_timeouts();
    }

    #[cfg(test)]
    pub(crate) async fn hold_watermark_permit(
        &self,
        organization: Uuid,
        channel: Uuid,
    ) -> impl Drop {
        self.admission()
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
