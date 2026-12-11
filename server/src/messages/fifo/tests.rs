use super::*;
use crate::messages::delivery::Delivery;
use std::task::{Context, Poll, Waker};

#[tokio::test(start_paused = true)]
async fn fifo_handoff_preserves_order_when_second_writer_polls_first() {
    let mut delivery = Delivery::default();
    delivery.enable_send_fifo();
    let admission = delivery.admission();
    let (org, channel) = (Uuid::new_v4(), Uuid::new_v4());
    let mut first = admission.reserve_send(org, channel).unwrap();
    let mut second = admission.reserve_send(org, channel).unwrap();
    let _first_work = delivery.handoff_writer(&mut first);
    let _second_work = delivery.handoff_writer(&mut second);

    let mut second = std::pin::pin!(second.acquire());
    let mut cx = Context::from_waker(Waker::noop());
    assert!(second.as_mut().poll(&mut cx).is_pending());
    let first = first.acquire().await.unwrap();
    assert!(second.as_mut().poll(&mut cx).is_pending());
    drop(first);
    assert!(matches!(second.poll(&mut cx), Poll::Ready(Ok(_))));
}

#[tokio::test(start_paused = true)]
async fn fifo_expires_queued_tickets_at_their_original_deadlines() {
    let dispatcher = Arc::new(Dispatcher::default());
    let key = (Uuid::new_v4(), Uuid::new_v4());
    let mut active = dispatcher.enqueue(key);
    active.enter().await.unwrap();
    let mut expires = dispatcher.enqueue(key);
    tokio::time::advance(Duration::from_secs(25)).await;
    let mut follows = dispatcher.enqueue(key);

    {
        let mut waiting = std::pin::pin!(expires.enter());
        assert!(
            tokio::time::timeout(Duration::from_secs(4), &mut waiting)
                .await
                .is_err()
        );
        assert!(matches!(
            waiting.await,
            Err(MessageError::AdmissionRejected)
        ));
    }
    assert_eq!(Instant::now() - active.enqueued, SEND_ADMISSION_WAIT);
    drop(expires);
    drop(active);
    follows.enter().await.unwrap();
    drop(follows);
    let queue = lock_ignoring_poison(&dispatcher.0);
    assert_eq!(queue.depth, 0);
    assert!(queue.lanes.is_empty());
}

#[tokio::test(start_paused = true)]
async fn fifo_uses_enqueue_order_and_prunes_cancelled_and_abandoned_heads() {
    let dispatcher = Arc::new(Dispatcher::default());
    let key = (Uuid::new_v4(), Uuid::new_v4());
    let first = dispatcher.enqueue(key);
    let cancelled = dispatcher.enqueue(key);
    let granted_then_dropped = dispatcher.enqueue(key);
    let mut last = dispatcher.enqueue(key);
    let mut other_org = dispatcher.enqueue((Uuid::new_v4(), key.1));
    other_org.enter().await.unwrap();
    drop(other_org);
    drop(cancelled);

    {
        let mut last_turn = std::pin::pin!(last.enter());
        assert!(
            tokio::time::timeout(Duration::from_secs(1), &mut last_turn)
                .await
                .is_err()
        );
        drop(first);
        assert!(
            tokio::time::timeout(Duration::from_secs(1), &mut last_turn)
                .await
                .is_err()
        );
        drop(granted_then_dropped);
        last_turn.await.unwrap();
    }
    drop(last);
    let queue = lock_ignoring_poison(&dispatcher.0);
    assert_eq!(queue.depth, 0);
    assert!(queue.lanes.is_empty());
}

fn send(dispatcher: &Arc<Dispatcher>, delivery: &Delivery, key: Key, body: &str) -> Ticket {
    use crate::messages::{SendMessageRequest, limiter::Begin};

    let sender = Uuid::new_v4();
    let client = Uuid::new_v4();
    let waiter = delivery.admission().reserve_send(key.0, key.1).unwrap();
    let Ok(Begin::Leader(mut lead)) = delivery.send_limiter.begin((key.0, sender, client), 0)
    else {
        panic!("fresh limiter key");
    };
    lead.charge().unwrap();
    let (job, _response) = Job::new(
        waiter,
        (sender, 0),
        SendMessageRequest {
            history_generation: None,
            client_message_id: client,
            body: body.into(),
            topic_name: None,
            reply_to: None,
        },
        lead,
        delivery.work.enter(),
    );
    dispatcher.enqueue_send(key, job)
}

#[tokio::test(start_paused = true)]
async fn fifo_group_selection_uses_target_cap_byte_bound_and_barriers() {
    let dispatcher = Arc::new(Dispatcher::default());
    let delivery = Delivery::default();
    let key = (Uuid::new_v4(), Uuid::new_v4());
    let started = Instant::now();
    for (queued, expected, body) in [
        (1, 1, "ascii"),
        (7, 7, "ascii"),
        (9, 8, "ascii"),
        (4, 2, &"ﷺ".repeat(4000)),
    ] {
        let mut head = send(&dispatcher, &delivery, key, body);
        let followers: Vec<_> = (1..queued)
            .map(|_| send(&dispatcher, &delivery, key, body))
            .collect();
        assert_eq!(head.collect().await.len(), expected);
        assert_eq!(dispatcher.depth(), queued - expected);
        assert_eq!(Instant::now(), started);
        drop((head, followers));
    }
    let mut first = send(&dispatcher, &delivery, key, "before");
    let second = send(&dispatcher, &delivery, key, "before");
    let mut barrier = dispatcher.enqueue(key);
    let mut after = send(&dispatcher, &delivery, key, "after");
    assert_eq!(first.collect().await.len(), 2);
    assert_eq!(Instant::now(), started);
    drop((first, second));
    barrier.enter().await.unwrap();
    drop(barrier);
    assert_eq!(after.collect().await.len(), 1);
    drop(after);
    assert_eq!(dispatcher.depth(), 0);
    assert!(lock_ignoring_poison(&dispatcher.0).lanes.is_empty());
    assert_eq!(delivery.admission().queued_sends(), 0);
    assert_eq!(delivery.send_limiter.pending(), 0);
}

#[tokio::test(start_paused = true)]
async fn fifo_group_selects_an_oversized_head_on_its_own() {
    use crate::messages::send::preparation::{GROUP_BYTE_CAP, group_bytes};

    let dispatcher = Arc::new(Dispatcher::default());
    let delivery = Delivery::default();
    let key = (Uuid::new_v4(), Uuid::new_v4());
    let oversized = "ﷺ".repeat(10_000);
    assert!(group_bytes(&oversized) > GROUP_BYTE_CAP);
    let mut head = send(&dispatcher, &delivery, key, &oversized);
    let mut follower = send(&dispatcher, &delivery, key, "follower");

    assert_eq!(head.collect().await.len(), 1);
    assert_eq!(dispatcher.depth(), 1);
    drop(head);
    assert_eq!(follower.collect().await.len(), 1);
}

#[tokio::test(start_paused = true)]
async fn fifo_group_formation_waits_at_most_eight_ms_and_leaves_cold_lane_free() {
    let dispatcher = Arc::new(Dispatcher::default());
    let delivery = Delivery::default();
    let key = (Uuid::new_v4(), Uuid::new_v4());
    let mut head = send(&dispatcher, &delivery, key, "hot");
    let second = send(&dispatcher, &delivery, key, "hot");
    let mut formation = std::pin::pin!(head.collect());
    let started = Instant::now();
    assert!(
        formation
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending()
    );
    let mut cold = send(&dispatcher, &delivery, (key.0, Uuid::new_v4()), "cold");
    assert_eq!(cold.collect().await.len(), 1);
    assert_eq!(Instant::now(), started);
    tokio::time::advance(Duration::from_millis(7)).await;
    assert!(
        formation
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending()
    );
    tokio::time::advance(Duration::from_millis(1)).await;
    assert_eq!(formation.await.len(), 2);
    assert_eq!(Instant::now() - started, Duration::from_millis(8));
    drop(second);
}

#[tokio::test(start_paused = true)]
async fn fifo_group_expired_head_cannot_take_a_grant_or_block_later_tickets() {
    let dispatcher = Arc::new(Dispatcher::default());
    let delivery = Delivery::default();
    let key = (Uuid::new_v4(), Uuid::new_v4());
    let mut active = dispatcher.enqueue(key);
    active.enter().await.unwrap();
    let mut head = send(&dispatcher, &delivery, key, "expires");
    tokio::time::advance(SEND_ADMISSION_WAIT - Duration::from_millis(1)).await;
    let mut next = send(&dispatcher, &delivery, key, "live");
    let follower = send(&dispatcher, &delivery, key, "live");
    drop(active);
    {
        let mut formation = std::pin::pin!(head.collect());
        assert!(
            formation
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_pending()
        );
        tokio::time::advance(Duration::from_millis(1)).await;
        assert!(formation.await.is_empty());
    }
    drop(head);
    assert_eq!(next.collect().await.len(), 2);
    drop((next, follower));
    assert!(lock_ignoring_poison(&dispatcher.0).lanes.is_empty());
}

#[tokio::test(start_paused = true)]
async fn fifo_group_formation_releases_at_seven_without_restarting_its_timer() {
    let dispatcher = Arc::new(Dispatcher::default());
    let delivery = Delivery::default();
    let key = (Uuid::new_v4(), Uuid::new_v4());
    let mut head = send(&dispatcher, &delivery, key, "hot");
    let mut followers = vec![send(&dispatcher, &delivery, key, "hot")];
    let mut formation = std::pin::pin!(head.collect());
    assert!(
        formation
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending()
    );
    tokio::time::advance(Duration::from_millis(3)).await;
    followers.extend((0..4).map(|_| send(&dispatcher, &delivery, key, "hot")));
    assert!(
        formation
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending()
    );
    followers.push(send(&dispatcher, &delivery, key, "hot"));
    assert_eq!(formation.await.len(), 7);
}
