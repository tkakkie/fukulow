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
