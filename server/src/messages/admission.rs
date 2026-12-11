use super::{MessageError, fifo};
use crate::observability::{
    Admission as Rejection, admission,
    watermark_timing::{Caller, Outcome, Scope, Timer},
};
use crate::{database::InternalError, lock_ignoring_poison};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore},
    time::Instant,
};
use uuid::Uuid;

type ChannelKey = (Uuid, Uuid);
#[cfg(test)]
pub(super) static BEFORE_SEND_WAITER_RELEASE: crate::test_support::Gates<ChannelKey> =
    crate::test_support::Gates::new();

const ADMISSION_WAIT: Duration = Duration::from_secs(1);
pub(super) const SEND_ADMISSION_WAIT: Duration = Duration::from_secs(30);
pub(super) const CHANNEL_QUEUE_CAP: usize = 256;
pub(super) const GLOBAL_QUEUE_CAP: usize = 2_048;
pub(super) const WORK_TIMEOUT: Duration = Duration::from_secs(10);

pub(super) async fn within_work_deadline<T>(
    work: impl Future<Output = Result<T, MessageError>>,
) -> Result<T, MessageError> {
    tokio::time::timeout(WORK_TIMEOUT, work)
        .await
        .map_err(|_| MessageError::from(InternalError::Deadline))?
}

pub(super) struct Admission {
    send_admitted: sqlx::PgPool,
    send: Arc<Semaphore>,
    watermark: Arc<Semaphore>,
    channels: Mutex<HashMap<ChannelKey, Arc<Slots>>>,
    queued: Mutex<Queued>,
    #[cfg(test)]
    hold_watermark_timeouts: std::sync::atomic::AtomicBool,
    #[cfg(test)]
    watermark_events: Mutex<Vec<(Uuid, Uuid, &'static str)>>,
}

#[derive(Default)]
struct Queued {
    total: usize,
    channels: HashMap<ChannelKey, usize>,
}

pub(super) struct SendWaiter {
    admission: Arc<Admission>,
    key: ChannelKey,
    fifo: Option<fifo::Ticket>,
}

impl SendWaiter {
    pub(super) fn key(&self) -> ChannelKey {
        self.key
    }

    pub(super) fn enqueue(&mut self, dispatcher: &Arc<fifo::Dispatcher>) {
        self.fifo = Some(dispatcher.enqueue(self.key));
    }

    pub(super) fn mark_move(&mut self) {
        if let Some(turn) = &mut self.fifo {
            turn.mark_move();
        }
    }

    pub(super) async fn acquire(self) -> Result<SendPermit, MessageError> {
        self.enter_channel().await?.admit().await
    }

    pub(super) async fn enter_channel(mut self) -> Result<SendLane, MessageError> {
        let (permit, deadline, idle) = if let Some(ticket) = &mut self.fifo {
            ticket.enter().await?;
            (None, ticket.deadline(), Some(ticket.idle()))
        } else {
            // Wait outside the pool for as long as the former pool acquire budget.
            let deadline = Instant::now() + SEND_ADMISSION_WAIT;
            let mut permit = self.admission.channel_permit(self.key);
            permit
                .acquire_channel(None, deadline)
                .await
                .map_err(|_| MessageError::AdmissionRejected)?;
            (Some(permit), deadline, None)
        };
        Ok(SendLane {
            admission: self.admission.clone(),
            key: self.key,
            permit,
            deadline,
            idle,
            queued: Some(self),
        })
    }

    pub(super) fn group_lane(&self, deadline: Instant, turn: &fifo::Ticket) -> SendLane {
        SendLane {
            admission: self.admission.clone(),
            key: self.key,
            permit: None,
            deadline,
            idle: Some(turn.idle()),
            queued: None,
        }
    }
}

pub(super) struct SendLane {
    admission: Arc<Admission>,
    key: ChannelKey,
    permit: Option<Permit>,
    deadline: Instant,
    idle: Option<fifo::Idle>,
    queued: Option<SendWaiter>,
}

impl SendLane {
    pub(super) fn deadline(&self) -> Instant {
        self.deadline
    }

    pub(super) fn is_ordered(&self) -> bool {
        self.permit.is_none()
    }

    pub(super) fn records_expiry(&self) -> bool {
        // The batch records expiry for each collected job.
        self.queued.is_some()
    }

    pub(super) async fn admit(self) -> Result<SendPermit, MessageError> {
        self.admit_with(None).await
    }

    pub(super) async fn admit_with(
        mut self,
        group: Option<&fifo::Ticket>,
    ) -> Result<SendPermit, MessageError> {
        // FIFO owns the Channel during preparation without taking its semaphore.
        let mut permit = match self.permit.take() {
            Some(permit) => permit,
            None => {
                let mut permit = self.admission.channel_permit(self.key);
                permit.record_rejections = self.records_expiry();
                permit
                    .acquire_channel(None, self.deadline)
                    .await
                    .map_err(|_| MessageError::AdmissionRejected)?;
                permit.hold = group
                    .or_else(|| self.queued.as_ref().and_then(|waiter| waiter.fifo.as_ref()))
                    .map(fifo::Ticket::hold);
                drop(self.idle.take());
                permit
            }
        };
        permit
            .acquire_global(None, self.deadline)
            .await
            .map_err(|_| MessageError::AdmissionRejected)?;
        if Instant::now() >= self.deadline {
            if permit.record_rejections {
                admission(Rejection::SendGlobal);
            }
            return Err(MessageError::AdmissionRejected);
        }
        // Reservations end at admission. Group reservations are owned by the
        // dispatcher and are settled individually before the checkout.
        Ok(SendPermit {
            permit,
            _turn: self.queued.as_mut().and_then(|waiter| waiter.fifo.take()),
        })
    }
}

impl Drop for SendWaiter {
    fn drop(&mut self) {
        #[cfg(test)]
        if let Some(gate) = BEFORE_SEND_WAITER_RELEASE.take(&self.key) {
            tokio::runtime::Handle::current().block_on(async {
                let _ = tokio::time::timeout(Duration::from_secs(10), gate.pause()).await;
            });
        }
        drop(self.fifo.take());
        let mut queued = lock_ignoring_poison(&self.admission.queued);
        queued.total -= 1;
        if let Some(count) = queued.channels.get_mut(&self.key) {
            *count -= 1;
            if *count == 0 {
                queued.channels.remove(&self.key);
            }
        }
    }
}

struct Slots {
    watermark: Arc<Semaphore>,
    send: Arc<Semaphore>,
}

struct Permit {
    admission: Arc<Admission>,
    key: ChannelKey,
    record_rejections: bool,
    hold: Option<fifo::Hold>,
    slots: Option<Arc<Slots>>,
    channel: Option<OwnedSemaphorePermit>,
    global: Option<OwnedSemaphorePermit>,
}

pub(super) struct SendPermit {
    permit: Permit,
    // Release the physical permits before the next FIFO head can run.
    _turn: Option<fifo::Ticket>,
}

pub(super) struct CheckedOutSendPermit {
    _permit: SendPermit,
}

impl SendPermit {
    #[cfg(test)]
    pub(super) fn take_turn(&mut self) -> Option<fifo::Ticket> {
        self._turn.take()
    }

    pub(super) async fn checkout(
        self,
    ) -> Result<(crate::database::Checkout, CheckedOutSendPermit), sqlx::Error> {
        let connection = crate::database::acquire_from(
            &self.permit.admission.send_admitted,
            crate::database::PoolKind::SendAdmitted,
        )
        .await?;
        Ok((connection, CheckedOutSendPermit { _permit: self }))
    }
}

pub(super) struct WatermarkPermit {
    _permit: Permit,
}

impl Admission {
    pub(super) async fn retry_send_in_turn(
        self: &Arc<Self>,
        key: ChannelKey,
        deadline: Instant,
        turn: &fifo::Ticket,
    ) -> Result<SendPermit, InternalError> {
        let mut permit = self.channel_permit(key);
        permit.acquire_channel(None, deadline).await?;
        permit.hold = Some(turn.hold());
        permit.acquire_global(None, deadline).await?;
        if Instant::now() >= deadline {
            return Err(InternalError::Deadline);
        }
        Ok(SendPermit {
            permit,
            _turn: None,
        })
    }

    pub(super) async fn close_admitted_pool(&self) {
        self.send_admitted.close().await;
    }

    #[cfg(test)]
    pub(super) fn record_watermark_event(
        &self,
        organization: Uuid,
        channel: Uuid,
        event: &'static str,
    ) {
        self.watermark_events
            .lock()
            .unwrap()
            .push((organization, channel, event));
    }

    #[cfg(test)]
    pub(super) fn take_watermark_events(&self) -> Vec<(Uuid, Uuid, &'static str)> {
        std::mem::take(&mut *self.watermark_events.lock().unwrap())
    }

    #[cfg(test)]
    pub(super) fn hold_watermark_timeouts(&self) {
        self.hold_watermark_timeouts
            .store(true, std::sync::atomic::Ordering::Relaxed);
    }

    #[cfg(test)]
    pub(super) fn available_permits(&self) -> usize {
        self.send.available_permits() + self.watermark.available_permits()
    }

    #[cfg(test)]
    pub(super) fn test_channel_send_held(&self, organization: Uuid, channel: Uuid) -> bool {
        lock_ignoring_poison(&self.channels)
            .get(&(organization, channel))
            .is_some_and(|slots| slots.send.available_permits() == 0)
    }

    #[cfg(test)]
    pub(super) fn queued_sends(&self) -> usize {
        self.queued.lock().unwrap().total
    }

    pub(super) fn new(send_admitted: sqlx::PgPool, watermark: usize) -> Arc<Self> {
        let send = send_admitted.options().get_max_connections() as usize;
        Arc::new(Self {
            send_admitted,
            send: Arc::new(Semaphore::new(send)),
            watermark: Arc::new(Semaphore::new(watermark)),
            channels: Default::default(),
            queued: Default::default(),
            #[cfg(test)]
            hold_watermark_timeouts: Default::default(),
            #[cfg(test)]
            watermark_events: Default::default(),
        })
    }

    #[cfg(test)]
    pub(super) fn for_test(send: u32, watermark: usize) -> Arc<Self> {
        Self::new(
            sqlx::postgres::PgPoolOptions::new()
                .max_connections(send)
                .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
                .unwrap(),
            watermark,
        )
    }

    // Reserve before spawning or registering a work-admission Channel entry.
    pub(super) fn reserve_send(
        self: &Arc<Self>,
        organization: Uuid,
        channel: Uuid,
    ) -> Result<SendWaiter, super::MessageError> {
        let key = (organization, channel);
        let mut queued = lock_ignoring_poison(&self.queued);
        let scope = if queued.total >= GLOBAL_QUEUE_CAP {
            Some(Rejection::SendGlobalQueue)
        } else if queued.channels.get(&key).copied().unwrap_or(0) >= CHANNEL_QUEUE_CAP {
            Some(Rejection::SendChannelQueue)
        } else {
            None
        };
        if let Some(scope) = scope {
            admission(scope);
            return Err(super::MessageError::AdmissionRejected);
        }
        queued.total += 1;
        *queued.channels.entry(key).or_default() += 1;
        Ok(SendWaiter {
            admission: self.clone(),
            key,
            fifo: None,
        })
    }

    pub(super) async fn acquire_watermark(
        self: &Arc<Self>,
        organization: Uuid,
        channel: Uuid,
        caller: Caller,
    ) -> Result<WatermarkPermit, InternalError> {
        Ok(WatermarkPermit {
            _permit: self
                .acquire_permit(organization, channel, Some(caller))
                .await?,
        })
    }

    #[cfg(test)]
    pub(super) async fn acquire(
        self: &Arc<Self>,
        organization: Uuid,
        channel: Uuid,
        caller: Option<Caller>,
    ) -> Result<impl Drop, InternalError> {
        self.acquire_permit(organization, channel, caller).await
    }

    async fn acquire_permit(
        self: &Arc<Self>,
        organization: Uuid,
        channel: Uuid,
        caller: Option<Caller>,
    ) -> Result<Permit, InternalError> {
        let send = caller.is_none();
        let mut permit = self.channel_permit((organization, channel));
        // Contract tests retain both FIFO limits without measuring runner speed.
        // This switch belongs to one Admission, shared only by its Delivery clones.
        #[cfg(test)]
        if !send
            && self
                .hold_watermark_timeouts
                .load(std::sync::atomic::Ordering::Relaxed)
        {
            permit.channel = Some(
                permit
                    .channel_slots(false)?
                    .clone()
                    .acquire_owned()
                    .await
                    .unwrap(),
            );
            permit.global = Some(self.watermark.clone().acquire_owned().await.unwrap());
            return Ok(permit);
        }
        let deadline = Instant::now()
            + if send {
                SEND_ADMISSION_WAIT
            } else {
                ADMISSION_WAIT
            };
        permit.acquire_channel(caller, deadline).await?;
        permit.acquire_global(caller, deadline).await?;
        Ok(permit)
    }

    fn channel_permit(self: &Arc<Self>, key: ChannelKey) -> Permit {
        let slots = lock_ignoring_poison(&self.channels)
            .entry(key)
            .or_insert_with(|| {
                Arc::new(Slots {
                    watermark: Arc::new(Semaphore::new(4)),
                    send: Arc::new(Semaphore::new(1)),
                })
            })
            .clone();
        // Construct before awaiting so cancellation also removes idle Channel entries.
        Permit {
            admission: self.clone(),
            key,
            record_rejections: true,
            hold: None,
            slots: Some(slots),
            channel: None,
            global: None,
        }
    }
}

impl Permit {
    fn channel_slots(&self, send: bool) -> Result<&Arc<Semaphore>, InternalError> {
        let slots = self.slots.as_ref().ok_or(InternalError::Invariant)?;
        Ok(if send { &slots.send } else { &slots.watermark })
    }

    async fn acquire_channel(
        &mut self,
        caller: Option<Caller>,
        deadline: Instant,
    ) -> Result<(), InternalError> {
        let send = caller.is_none();
        let rejection = if send {
            Rejection::SendChannel
        } else {
            Rejection::WatermarkChannel
        };
        let acquired = acquire(
            self.channel_slots(send)?,
            deadline,
            self.record_rejections.then_some(rejection),
            caller,
            Scope::Channel,
        )
        .await;
        #[cfg(test)]
        if !send && acquired.is_err() {
            probe::refused("channel_rejection");
            self.admission
                .record_watermark_event(self.key.0, self.key.1, "channel_rejection");
        }
        self.channel = Some(acquired?);
        Ok(())
    }

    async fn acquire_global(
        &mut self,
        caller: Option<Caller>,
        deadline: Instant,
    ) -> Result<(), InternalError> {
        let send = caller.is_none();
        let global = if send {
            &self.admission.send
        } else {
            &self.admission.watermark
        };
        let rejection = if send {
            Rejection::SendGlobal
        } else {
            Rejection::WatermarkGlobal
        };
        let acquired = acquire(
            global,
            deadline,
            self.record_rejections.then_some(rejection),
            caller,
            Scope::Global,
        )
        .await;
        #[cfg(test)]
        if !send && acquired.is_err() {
            probe::refused("global_rejection");
            self.admission
                .record_watermark_event(self.key.0, self.key.1, "global_rejection");
        }
        self.global = Some(acquired?);
        Ok(())
    }
}

async fn acquire(
    semaphore: &Arc<Semaphore>,
    deadline: Instant,
    rejection: Option<Rejection>,
    caller: Option<Caller>,
    scope: Scope,
) -> Result<OwnedSemaphorePermit, InternalError> {
    let timer = caller.map(|caller| Timer::admission(caller, scope));
    let result = tokio::time::timeout_at(deadline, semaphore.clone().acquire_owned()).await;
    if let Some(timer) = timer {
        match &result {
            Ok(Ok(_)) => timer.finish(Outcome::Success),
            Err(_) => timer.finish(Outcome::Failure),
            Ok(Err(_)) => timer.disarm(),
        }
    }
    match result {
        Ok(Ok(permit)) => Ok(permit),
        _ => {
            if let Some(rejection) = rejection {
                admission(rejection);
            }
            Err(InternalError::Saturated)
        }
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        drop(self.global.take());
        drop(self.channel.take());
        let mut channels = lock_ignoring_poison(&self.admission.channels);
        // Release the registry reference while locked, including concurrent last exits.
        drop(self.slots.take());
        if channels
            .get(&self.key)
            .is_some_and(|slots| Arc::strong_count(slots) == 1)
        {
            channels.remove(&self.key);
        }
        drop(channels);
        drop(self.hold.take());
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
pub(crate) mod probe;
#[cfg(test)]
mod timing;
