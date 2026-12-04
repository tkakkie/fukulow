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
