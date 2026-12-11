use super::*;
use crate::test_support::{Gate, Gates};

static BEFORE: Gates<Uuid> = Gates::new();
static AFTER: Gates<Uuid> = Gates::new();

pub(in crate::messages) struct Pause(Arc<Gate>);

impl Pause {
    pub(in crate::messages) async fn entered(&self) {
        self.0.entered().await;
    }

    pub(in crate::messages) fn release(&self) {
        self.0.release();
    }
}

impl Drop for Pause {
    fn drop(&mut self) {
        self.0.release();
    }
}

pub(in crate::messages) fn pause_preparation(key: Uuid) -> Pause {
    Pause(BEFORE.register(key))
}

pub(super) fn before_extract(key: Uuid) {
    pause(&BEFORE, key);
}

pub(super) fn after_extract(key: Uuid) {
    pause(&AFTER, key);
}

fn pause(gates: &Gates<Uuid>, key: Uuid) {
    if let Some(gate) = gates.take(&key) {
        tokio::runtime::Handle::current().block_on(gate.pause());
    }
}

use crate::messages::admission::Admission;
use std::{pin::Pin, time::Duration};

fn input(key: Uuid) -> SendMessageRequest {
    SendMessageRequest {
        client_message_id: key,
        body: "a\u{345}\u{300}b".into(),
        history_generation: None,
        topic_name: None,
        reply_to: None,
    }
}

async fn new_lane(admission: &Arc<Admission>, org: Uuid, channel: Uuid) -> SendLane {
    admission
        .reserve_send(org, channel)
        .unwrap()
        .enter_channel()
        .await
        .unwrap()
}

async fn assert_pending<F: Future>(future: Pin<&mut F>) {
    tokio::select! {
        biased;
        _ = future => panic!("completed while a reservation was held"),
        _ = std::future::ready(()) => {}
    }
}

#[tokio::test]
async fn send_preparation_limits_running_retained_and_admitted_sets() {
    let prep = Preparation::default();
    let admission = Admission::for_test(4, 8);
    let work = Work::default();
    let org = Uuid::new_v4();
    let mut workers = Vec::new();
    for _ in 0..2 {
        let key = Uuid::new_v4();
        let gate = pause_preparation(key);
        let lane = new_lane(&admission, org, Uuid::new_v4()).await;
        let task = tokio::spawn({
            let (prep, work) = (prep.clone(), work.clone());
            async move { prep.prepare(lane, input(key), &work).await.unwrap() }
        });
        gate.entered().await;
        workers.push((gate, task));
    }
    assert_eq!(prep.workers.available_permits(), 0);
    assert_eq!(prep.retained.available_permits(), 6);
    assert_eq!(admission.available_permits(), 12);
    let mut next = std::pin::pin!(prep.prepare(
        new_lane(&admission, org, Uuid::new_v4()).await,
        input(Uuid::new_v4()),
        &work,
    ));
    assert_pending(next.as_mut()).await;
    assert_eq!(prep.retained.available_permits(), 5);
    let mut retained = Vec::new();
    for (gate, task) in workers {
        gate.release();
        retained.push(task.await.unwrap());
    }
    retained.push(next.await.unwrap());
    for _ in retained.len()..8 {
        let lane = new_lane(&admission, org, Uuid::new_v4()).await;
        retained.push(
            prep.prepare(lane, input(Uuid::new_v4()), &work)
                .await
                .unwrap(),
        );
    }
    assert_eq!(prep.retained.available_permits(), 0);
    assert_eq!(prep.workers.available_permits(), 2);
    let mut ninth = std::pin::pin!(prep.prepare(
        new_lane(&admission, org, Uuid::new_v4()).await,
        input(Uuid::new_v4()),
        &work,
    ));
    assert_pending(ninth.as_mut()).await;

    let mut admitted = Vec::new();
    for set in retained.drain(..4) {
        admitted.push(set.admit().await.unwrap());
    }
    let ninth = ninth.await.unwrap();
    assert_eq!(prep.retained.available_permits(), 3);
    let mut ninth = std::pin::pin!(ninth.admit());
    assert_pending(ninth.as_mut()).await;
    // A set waiting for the global permit still holds its memory ticket.
    assert_eq!(prep.retained.available_permits(), 3);
    // The distinct watermark quota still admits a read while every writer is held.
    let watermark = admission
        .acquire(
            org,
            Uuid::new_v4(),
            Some(crate::messages::WatermarkCaller::Projection),
        )
        .await
        .unwrap();
    assert_eq!(admission.available_permits(), 7);
    drop(watermark);
    drop(admitted.pop());
    admitted.push(ninth.await.unwrap());
    drop((admitted, retained));
    assert_eq!(prep.retained.available_permits(), 8);
    assert_eq!(admission.queued_sends(), 0);
    assert_eq!(admission.available_permits(), 12);
    work.drained().await;
}

#[tokio::test]
async fn edit_preparation_retains_two_tickets_until_admitted() {
    let prep = Preparation::default();
    let admission = Admission::for_test(4, 8);
    let work = Work::default();
    let lane = new_lane(&admission, Uuid::new_v4(), Uuid::new_v4()).await;
    let prepared = prep
        .prepare_edit(lane, &work, "old".into(), "new".into(), Uuid::new_v4())
        .await
        .unwrap();
    assert_eq!(prep.retained.available_permits(), RETAINED - 2);
    let (_permit, _terms) = prepared.admit().await.unwrap();
    assert_eq!(prep.retained.available_permits(), RETAINED);
}

#[tokio::test]
async fn cancelled_preparation_keeps_reservations_until_worker_stops() {
    let prep = Preparation::default();
    let admission = Admission::for_test(4, 8);
    let work = Work::default();
    let org = Uuid::new_v4();
    let channel = Uuid::new_v4();
    let key = Uuid::new_v4();
    let gate = pause_preparation(key);
    let extracted = Pause(AFTER.register(key));
    let lane = new_lane(&admission, org, channel).await;
    let task = tokio::spawn({
        let (prep, work) = (prep.clone(), work.clone());
        async move { prep.prepare(lane, input(key), &work).await }
    });
    gate.entered().await;
    task.abort();
    assert!(task.await.err().unwrap().is_cancelled());
    assert_eq!(prep.retained.available_permits(), 7);
    assert_eq!(prep.workers.available_permits(), 1);
    assert_eq!(admission.queued_sends(), 1);
    let mut following = std::pin::pin!(
        admission
            .reserve_send(org, channel)
            .unwrap()
            .enter_channel()
    );
    assert_pending(following.as_mut()).await;
    assert_pending(std::pin::pin!(work.drained())).await;
    gate.release();
    tokio::time::timeout(Duration::from_secs(5), work.drained())
        .await
        .unwrap();
    assert_eq!(extracted.0.pending_entries(), 0);
    assert_eq!(prep.retained.available_permits(), 8);
    assert_eq!(prep.workers.available_permits(), 2);
    drop(following.await.unwrap());
    assert_eq!(admission.queued_sends(), 0);
}

#[tokio::test]
async fn panicking_preparation_releases_reservations_without_unknown_commit_credit() {
    preparation_panic(false).await;
}

#[tokio::test]
async fn fifo_panicking_preparation_releases_the_head_and_memory() {
    preparation_panic(true).await;
}

async fn preparation_panic(fifo: bool) {
    let prep = Preparation::default();
    let admission = Admission::for_test(4, 8);
    let work = Work::default();
    let org = Uuid::new_v4();
    let channel = Uuid::new_v4();
    let key = Uuid::new_v4();
    let gate = pause_preparation(key);
    let dispatcher = Arc::new(crate::messages::fifo::Dispatcher::default());
    let next_lane = || async {
        let mut waiter = admission.reserve_send(org, channel).unwrap();
        if fifo {
            waiter.enqueue(&dispatcher);
        }
        waiter.enter_channel().await.unwrap()
    };
    let lane = next_lane().await;
    let task = tokio::spawn({
        let (prep, work) = (prep.clone(), work.clone());
        async move { prep.prepare(lane, input(key), &work).await }
    });
    gate.entered().await;
    gate.0.close();
    let error = task.await.unwrap().err().unwrap();
    assert!(matches!(error, MessageError::PreparationFailed));
    assert!(!error.send_outcome_unknown());
    work.drained().await;
    assert_eq!(prep.workers.available_permits(), 2);
    assert_eq!(prep.retained.available_permits(), 8);
    assert_eq!(admission.queued_sends(), 0);
    assert_eq!(admission.available_permits(), 12);
    if fifo {
        assert_eq!(dispatcher.depth(), 0);
    }
    drop(
        tokio::time::timeout(Duration::from_secs(1), next_lane())
            .await
            .unwrap(),
    );
}

#[tokio::test]
async fn fifo_preparation_expiry_releases_the_head_while_the_worker_winds_down() {
    use crate::messages::{admission::SEND_ADMISSION_WAIT, fifo::Dispatcher};

    let prep = Preparation::default();
    let admission = Admission::for_test(4, 8);
    let dispatcher = Arc::new(Dispatcher::default());
    let work = Work::default();
    let org = Uuid::new_v4();
    let channel = Uuid::new_v4();
    let key = Uuid::new_v4();
    let gate = pause_preparation(key);
    let enqueue = || {
        let mut waiter = admission.reserve_send(org, channel).unwrap();
        waiter.enqueue(&dispatcher);
        waiter
    };
    let lane = enqueue().enter_channel().await.unwrap();
    let preparing = tokio::spawn({
        let (prep, work) = (prep.clone(), work.clone());
        async move { prep.prepare(lane, input(key), &work).await }
    });
    gate.entered().await;
    // Even the physical permit for this Channel is free while its head prepares.
    drop(
        tokio::time::timeout(
            Duration::from_secs(1),
            admission.acquire(org, channel, None),
        )
        .await
        .unwrap()
        .unwrap(),
    );

    tokio::time::pause();
    tokio::time::advance(SEND_ADMISSION_WAIT - Duration::from_secs(1)).await;
    let mut following = std::pin::pin!(enqueue().enter_channel());
    assert_pending(following.as_mut()).await;
    // Cross the timer's scheduling tick while the gated blocking worker is active.
    tokio::time::advance(Duration::from_secs(2)).await;
    tokio::time::resume();
    assert!(matches!(
        tokio::time::timeout(Duration::from_secs(5), preparing)
            .await
            .unwrap()
            .unwrap(),
        Err(MessageError::AdmissionRejected)
    ));
    drop(following.await.unwrap());
    assert_eq!(admission.queued_sends(), 0);
    assert_eq!(dispatcher.depth(), 0);
    assert_eq!(prep.retained.available_permits(), RETAINED - 1);
    assert_pending(std::pin::pin!(work.drained())).await;
    gate.release();
    tokio::time::timeout(Duration::from_secs(5), work.drained())
        .await
        .unwrap();
    assert_eq!(prep.retained.available_permits(), RETAINED);
}

#[tokio::test]
async fn preparation_and_global_wait_share_remaining_channel_deadline() {
    let prep = Preparation::default();
    let admission = Admission::for_test(4, 8);
    let work = Work::default();
    let org = Uuid::new_v4();
    let channel = Uuid::new_v4();
    let key = Uuid::new_v4();
    let active = admission.acquire(org, channel, None).await.unwrap();
    let mut lane = std::pin::pin!(
        admission
            .reserve_send(org, channel)
            .unwrap()
            .enter_channel()
    );
    tokio::time::pause();
    let start = Instant::now();
    assert_pending(lane.as_mut()).await;
    tokio::time::advance(Duration::from_secs(11)).await;
    drop(active);
    let lane = lane.await.unwrap();
    let after = Pause(AFTER.register(key));
    // Await a real worker barrier before advancing the simulated time again.
    tokio::time::resume();
    let task = tokio::spawn({
        let (prep, work) = (prep.clone(), work.clone());
        async move { prep.prepare(lane, input(key), &work).await }
    });
    after.entered().await;
    let mut permits = Vec::new();
    for _ in 0..4 {
        permits.push(admission.acquire(org, Uuid::new_v4(), None).await.unwrap());
    }
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(12)).await;
    after.release();
    tokio::time::resume();
    let prepared = task.await.unwrap().ok().unwrap();
    tokio::time::pause();
    let result = timeout_at(start + Duration::from_secs(31), prepared.admit()).await;
    assert!(matches!(result, Ok(Err(MessageError::AdmissionRejected))));
    assert_eq!(prep.retained.available_permits(), 8);
    assert_eq!(admission.queued_sends(), 0);
    drop(permits);
}

#[tokio::test]
async fn send_group_weights_large_unicode_and_reserves_at_most_two_tickets() {
    let prep = Preparation::default();
    let admission = Admission::for_test(4, 8);
    let work = Work::default();
    let org = Uuid::new_v4();
    let large = "\u{fdfa}".repeat(4000);
    let byte_weight = group_bytes(&large);
    assert_eq!(group_tickets(byte_weight), Some(1));
    assert_eq!(group_tickets(2 * byte_weight), Some(2));
    assert_eq!(group_tickets(3 * byte_weight), None);
    assert_eq!(group_tickets(8 * group_bytes(&"x".repeat(4000))), Some(1));

    let group = |size| {
        (0..size)
            .map(|_| {
                let mut send = input(Uuid::new_v4());
                send.body.clone_from(&large);
                ((Uuid::new_v4(), 0), send)
            })
            .collect()
    };
    let too_large = prep
        .prepare_group(
            new_lane(&admission, org, Uuid::new_v4()).await,
            &work,
            group(3),
        )
        .await;
    assert!(matches!(
        too_large,
        Err(MessageError::Internal(
            crate::database::InternalError::Invariant
        ))
    ));
    assert_eq!(prep.retained.available_permits(), 8);
    let retained_group = prep
        .prepare_group(
            new_lane(&admission, org, Uuid::new_v4()).await,
            &work,
            group(2),
        )
        .await
        .unwrap();
    assert_eq!(prep.retained.available_permits(), 6);
    let other = prep
        .prepare(
            new_lane(&admission, org, Uuid::new_v4()).await,
            input(Uuid::new_v4()),
            &work,
        )
        .await
        .unwrap();
    assert_eq!(prep.retained.available_permits(), 5);
    let (permit, prepared) = retained_group.admit().await.unwrap();
    assert_eq!(prepared.len(), 2);
    assert_eq!(prep.retained.available_permits(), 7);
    drop((prepared, permit, other));
    assert_eq!(prep.retained.available_permits(), 8);
}
