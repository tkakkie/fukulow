use super::MessageError;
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
const ADMISSION_WAIT: Duration = Duration::from_secs(1);
const SEND_ADMISSION_WAIT: Duration = Duration::from_secs(30);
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
}

impl SendWaiter {
    pub(super) async fn acquire(self) -> Result<SendPermit, MessageError> {
        self.enter_channel().await?.admit().await
    }

    pub(super) async fn enter_channel(self) -> Result<SendLane, MessageError> {
        // Wait outside the pool for as long as the former pool acquire budget.
        let deadline = Instant::now() + SEND_ADMISSION_WAIT;
        let mut permit = self.admission.channel_permit(self.key);
        permit
            .acquire_channel(None, deadline)
            .await
            .map_err(|_| MessageError::AdmissionRejected)?;
        Ok(SendLane {
            permit,
            deadline,
            _queued: self,
        })
    }
}

pub(super) struct SendLane {
    permit: Permit,
    deadline: Instant,
    _queued: SendWaiter,
}

impl SendLane {
    pub(super) fn deadline(&self) -> Instant {
        self.deadline
    }

    pub(super) async fn admit(mut self) -> Result<SendPermit, MessageError> {
        self.permit
            .acquire_global(None, self.deadline)
            .await
            .map_err(|_| MessageError::AdmissionRejected)?;
        if Instant::now() >= self.deadline {
            admission(Rejection::SendGlobal);
            return Err(MessageError::AdmissionRejected);
        }
        // The queue reservation ends here, while both execution slots stay held.
        Ok(SendPermit(self.permit))
    }
}

impl Drop for SendWaiter {
    fn drop(&mut self) {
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
    slots: Option<Arc<Slots>>,
    channel: Option<OwnedSemaphorePermit>,
    global: Option<OwnedSemaphorePermit>,
}

pub(super) struct SendPermit(Permit);

pub(super) struct CheckedOutSendPermit {
    _permit: Permit,
}

impl SendPermit {
    pub(super) async fn checkout(
        self,
    ) -> Result<(crate::database::Checkout, CheckedOutSendPermit), sqlx::Error> {
        let connection = crate::database::acquire_from(
            &self.0.admission.send_admitted,
            crate::database::PoolKind::SendAdmitted,
        )
        .await?;
        Ok((connection, CheckedOutSendPermit { _permit: self.0 }))
    }
}

pub(super) struct WatermarkPermit {
    _permit: Permit,
}

impl Admission {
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
            rejection,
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
        let acquired = acquire(global, deadline, rejection, caller, Scope::Global).await;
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
    rejection: Rejection,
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
            admission(rejection);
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
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_queue_empty(admission: &Admission) {
        let queued = admission.queued.lock().unwrap();
        assert_eq!(queued.total, 0);
        assert!(queued.channels.is_empty());
        assert!(admission.channels.lock().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn held_watermark_timeouts_preserve_caps_and_permit_handoffs() {
        let admission = Admission::for_test(4, 8);
        admission.hold_watermark_timeouts();
        let organization = Uuid::new_v4();
        let channel = Uuid::new_v4();
        let mut held = Vec::new();
        for _ in 0..4 {
            held.push(
                admission
                    .acquire(organization, channel, Some(Caller::Projection))
                    .await
                    .unwrap(),
            );
        }
        let waiting = admission.acquire(organization, channel, Some(Caller::Projection));
        tokio::pin!(waiting);
        // Advance virtual time past the real deadline while all Channel slots
        // stay held. Releasing a slot, rather than runner speed, admits the next.
        assert!(
            tokio::time::timeout(ADMISSION_WAIT * 2, &mut waiting)
                .await
                .is_err()
        );
        assert_eq!(admission.watermark.available_permits(), 4);
        drop(held.pop());
        held.push(waiting.await.unwrap());
        for _ in 0..4 {
            held.push(
                admission
                    .acquire(organization, Uuid::new_v4(), Some(Caller::Projection))
                    .await
                    .unwrap(),
            );
        }
        let waiting = admission.acquire(organization, Uuid::new_v4(), Some(Caller::Projection));
        tokio::pin!(waiting);
        assert!(
            tokio::time::timeout(ADMISSION_WAIT * 2, &mut waiting)
                .await
                .is_err()
        );
        assert_eq!(admission.watermark.available_permits(), 0);
        drop(held.pop());
        drop(waiting.await.unwrap());
        drop(held);
        assert_queue_empty(&admission);
        assert_eq!(admission.available_permits(), 12);
    }

    #[tokio::test]
    async fn send_queue_caps_are_exact_and_rejections_never_register_channels() {
        let admission = Admission::for_test(4, 8);
        let organization = Uuid::new_v4();
        let channel = Uuid::new_v4();
        let mut queued = Vec::new();
        for _ in 0..CHANNEL_QUEUE_CAP - 1 {
            queued.push(admission.reserve_send(organization, channel).unwrap());
        }
        queued.push(admission.reserve_send(organization, channel).unwrap());
        assert!(matches!(
            admission.reserve_send(organization, channel),
            Err(super::super::MessageError::AdmissionRejected)
        ));
        // Same Channel id in another Organization and another Channel are independent.
        drop(admission.reserve_send(Uuid::new_v4(), channel).unwrap());
        drop(
            admission
                .reserve_send(organization, Uuid::new_v4())
                .unwrap(),
        );
        // One Organization can consume every global slot across its Channels.
        for _ in CHANNEL_QUEUE_CAP..GLOBAL_QUEUE_CAP - 1 {
            queued.push(
                admission
                    .reserve_send(organization, Uuid::new_v4())
                    .unwrap(),
            );
        }
        queued.push(
            admission
                .reserve_send(organization, Uuid::new_v4())
                .unwrap(),
        );
        let keys = admission.queued.lock().unwrap().channels.len();
        assert!(
            admission
                .reserve_send(Uuid::new_v4(), Uuid::new_v4())
                .is_err()
        );
        assert_eq!(admission.queued.lock().unwrap().channels.len(), keys);
        assert!(admission.channels.lock().unwrap().is_empty());
        drop(queued.pop());
        drop(
            admission
                .reserve_send(Uuid::new_v4(), Uuid::new_v4())
                .unwrap(),
        );
        drop(queued);
        assert_queue_empty(&admission);
    }

    #[tokio::test(start_paused = true)]
    async fn send_queue_slots_release_on_admission_completion_and_wait_expiry() {
        let admission = Admission::for_test(4, 8);
        let organization = Uuid::new_v4();
        let channel = Uuid::new_v4();
        let held = admission
            .reserve_send(organization, channel)
            .unwrap()
            .acquire()
            .await
            .unwrap();
        assert_eq!(admission.queued.lock().unwrap().total, 0);
        let started = tokio::time::Instant::now();
        assert!(matches!(
            admission
                .reserve_send(organization, channel)
                .unwrap()
                .acquire()
                .await,
            Err(super::super::MessageError::AdmissionRejected)
        ));
        assert_eq!(started.elapsed(), SEND_ADMISSION_WAIT);
        assert_eq!(admission.queued.lock().unwrap().total, 0);
        drop(held);
        assert_queue_empty(&admission);
    }

    #[tokio::test]
    async fn send_checkout_failure_releases_admission() {
        let admission = Admission::for_test(4, 8);
        admission.close_admitted_pool().await;
        let permit = admission
            .reserve_send(Uuid::new_v4(), Uuid::new_v4())
            .unwrap()
            .acquire()
            .await
            .unwrap();

        assert!(matches!(
            permit.checkout().await,
            Err(sqlx::Error::PoolClosed)
        ));
        assert_eq!(admission.send.available_permits(), 4);
        assert_queue_empty(&admission);
    }

    #[tokio::test]
    async fn send_queue_slots_release_on_cancellation_and_panic() {
        let admission = Admission::for_test(4, 8);
        let organization = Uuid::new_v4();
        let channel = Uuid::new_v4();
        let held = admission
            .reserve_send(organization, channel)
            .unwrap()
            .acquire()
            .await
            .unwrap();
        let waiter = admission.reserve_send(organization, channel).unwrap();
        let task = tokio::spawn(async move { waiter.acquire().await });
        tokio::task::yield_now().await;
        task.abort();
        assert!(matches!(task.await, Err(error) if error.is_cancelled()));
        assert_eq!(admission.queued.lock().unwrap().total, 0);
        let waiter = admission.reserve_send(organization, channel).unwrap();
        let task = tokio::spawn(async move {
            let _waiter = waiter;
            panic!("queue reservation panic regression");
        });
        assert!(task.await.unwrap_err().is_panic());
        assert_eq!(admission.queued.lock().unwrap().total, 0);
        drop(held);
        // An admitted task panic must also release work permits and registry entries.
        let permit = admission
            .reserve_send(organization, channel)
            .unwrap()
            .acquire()
            .await
            .unwrap();
        assert!(
            tokio::spawn(async move {
                let _permit = permit;
                panic!("admitted panic regression");
            })
            .await
            .unwrap_err()
            .is_panic()
        );
        assert_eq!(admission.available_permits(), 12);
        assert_queue_empty(&admission);
    }

    #[tokio::test(start_paused = true)]
    async fn send_admission_has_a_separate_longer_budget_without_holding_global_capacity() {
        let admission = Admission::for_test(4, 8);
        let organization = Uuid::new_v4();
        let channel = Uuid::new_v4();
        let held = admission
            .acquire(organization, channel, None)
            .await
            .unwrap();
        let waiting = admission.acquire(organization, channel, None);
        tokio::pin!(waiting);
        assert!(
            tokio::time::timeout(Duration::from_secs(2), &mut waiting)
                .await
                .is_err()
        );
        assert_eq!(admission.available_permits(), 11);
        drop(held);
        drop(waiting.await.unwrap());

        let held = admission
            .acquire(organization, channel, None)
            .await
            .unwrap();
        let started = tokio::time::Instant::now();
        assert!(
            admission
                .acquire(organization, channel, None)
                .await
                .is_err()
        );
        assert_eq!(started.elapsed(), SEND_ADMISSION_WAIT);
        drop(held);
        assert_eq!(admission.available_permits(), 12);
        assert!(admission.channels.lock().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn channel_caps_isolate_organizations_and_release_cancelled_and_rejected_waiters() {
        let admission = Admission::for_test(4, 8);
        let organization = Uuid::new_v4();
        let channel = Uuid::new_v4();
        let send = admission
            .acquire(organization, channel, None)
            .await
            .unwrap();
        let mut watermarks = Vec::new();
        for _ in 0..4 {
            watermarks.push(
                admission
                    .acquire(organization, channel, Some(Caller::Projection))
                    .await
                    .unwrap(),
            );
        }
        for send in [true, false] {
            assert!(
                tokio::time::timeout(
                    Duration::from_millis(1),
                    admission.acquire(organization, channel, (!send).then_some(Caller::Projection))
                )
                .await
                .is_err()
            );
            let error = admission
                .acquire(organization, channel, (!send).then_some(Caller::Projection))
                .await
                .err()
                .unwrap();
            assert!(matches!(error, InternalError::Saturated));
        }
        // Identical Channel UUID in another Organization has independent limits.
        drop(
            admission
                .acquire(Uuid::new_v4(), channel, None)
                .await
                .unwrap(),
        );
        drop(
            admission
                .acquire(organization, Uuid::new_v4(), Some(Caller::Projection))
                .await
                .unwrap(),
        );
        assert_eq!(admission.available_permits(), 7);
        assert_eq!(admission.channels.lock().unwrap().len(), 1);
        drop((send, watermarks));
        assert_eq!(admission.available_permits(), 12);
        assert!(admission.channels.lock().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn separate_budgets_preserve_pool_headroom_without_queueing_for_a_connection() {
        for (send, watermark) in [(1, 1), (1, 2), (3, 7), (4, 8), (8, 4)] {
            let admission = Admission::for_test(send, watermark);
            let organization = Uuid::new_v4();
            let mut work = Vec::new();
            for (count, caller) in [(send as usize, None), (watermark, Some(Caller::Projection))] {
                for _ in 0..count {
                    work.push(
                        admission
                            .acquire(organization, Uuid::new_v4(), caller)
                            .await
                            .unwrap(),
                    );
                }
                assert!(
                    admission
                        .acquire(organization, Uuid::new_v4(), caller)
                        .await
                        .is_err()
                );
            }
            let limit = send as usize + watermark;
            assert_eq!(admission.channels.lock().unwrap().len(), limit);
            drop(work);
            assert_eq!(admission.available_permits(), limit);
            assert!(admission.channels.lock().unwrap().is_empty());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn send_saturation_cannot_take_reserved_watermark_capacity() {
        let admission = Admission::for_test(4, 8);
        let organization = Uuid::new_v4();
        let mut sends = Vec::new();
        for _ in 0..4 {
            sends.push(
                admission
                    .acquire(organization, Uuid::new_v4(), None)
                    .await
                    .unwrap(),
            );
        }
        assert!(
            admission
                .acquire(organization, Uuid::new_v4(), None)
                .await
                .is_err()
        );
        let mut watermarks = Vec::new();
        for _ in 0..8 {
            watermarks.push(
                admission
                    .acquire(Uuid::new_v4(), Uuid::new_v4(), Some(Caller::Projection))
                    .await
                    .unwrap(),
            );
        }
        assert_eq!(admission.available_permits(), 0);
        drop((sends, watermarks));
        assert_eq!(admission.available_permits(), 12);
        assert!(admission.channels.lock().unwrap().is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_last_exits_remove_idle_channel_entries() {
        let admission = Admission::for_test(4, 8);
        let organization = Uuid::new_v4();
        let channel = Uuid::new_v4();
        let mut tasks = tokio::task::JoinSet::new();
        for _ in 0..128 {
            let admission = admission.clone();
            tasks.spawn(async move {
                let _permit = admission
                    .acquire(organization, channel, Some(Caller::Projection))
                    .await
                    .unwrap();
                tokio::task::yield_now().await;
            });
        }
        while let Some(result) = tasks.join_next().await {
            result.unwrap();
        }
        assert_eq!(admission.available_permits(), 12);
        assert!(admission.channels.lock().unwrap().is_empty());
    }
}

#[cfg(test)]
pub(crate) mod probe;
#[cfg(test)]
mod timing;
