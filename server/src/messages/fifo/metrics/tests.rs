use super::*;
use crate::{
    messages::{MessageError, admission::SEND_ADMISSION_WAIT, delivery::Delivery},
    observability::tests::Capture,
};
use serde_json::json;
use tokio::time::{advance, sleep};
use uuid::Uuid;

#[tokio::test(start_paused = true)]
async fn fifo_latency_counts_expired_waiters_and_failed_turns() {
    let mut delivery = Delivery::default();
    delivery.enable_send_fifo();
    let admission = delivery.admission();
    let (org, channel) = (Uuid::new_v4(), Uuid::new_v4());
    let blocking_permit = admission
        .reserve_send(org, channel)
        .unwrap()
        .acquire()
        .await
        .unwrap();
    let mut head = admission.reserve_send(org, channel).unwrap();
    let mut expires = admission.reserve_send(org, channel).unwrap();
    let _head_work = delivery.handoff_writer(&mut head);
    let _expires_work = delivery.handoff_writer(&mut expires);
    advance(Duration::from_millis(5)).await;
    let lane = head.enter_channel().await.unwrap();

    // The head enters FIFO, then times out acquiring the physical Channel permit.
    let (head_result, expires_result) = tokio::join!(lane.admit(), expires.enter_channel());
    assert!(matches!(head_result, Err(MessageError::AdmissionRejected)));
    assert!(matches!(
        expires_result,
        Err(MessageError::AdmissionRejected)
    ));
    drop(blocking_permit);

    let mut succeeds = admission.reserve_send(org, channel).unwrap();
    let _succeeds_work = delivery.handoff_writer(&mut succeeds);
    let permit = succeeds.acquire().await.unwrap();
    advance(Duration::from_millis(20)).await;
    drop(permit);

    let output = Capture::default();
    let _subscriber = tracing::subscriber::set_default(output.subscriber());
    let reporter = delivery.spawn_send_fifo_sampler().unwrap();
    tokio::task::yield_now().await;
    sleep(Duration::from_millis(1_001)).await;
    reporter.abort();
    let events = output.events();
    assert_eq!(events.len(), 7);
    let deadline_us = u64::try_from(SEND_ADMISSION_WAIT.as_micros()).unwrap();
    assert_eq!(
        events[2]["fields"],
        json!({
            "event": "send_fifo_latency", "version": 1, "sample_sequence": 1, "kind": "wait",
            "sum_us": deadline_us + 5_000, "count": 3,
            "le_100_us": 1, "le_1000_us": 1, "le_5000_us": 2, "le_10000_us": 2,
            "le_50000_us": 2, "le_100000_us": 2, "le_1000000_us": 2, "le_10000000_us": 2,
        })
    );
    assert_eq!(
        events[3]["fields"],
        json!({
            "event": "send_fifo_latency", "version": 1, "sample_sequence": 1, "kind": "hold",
            "sum_us": 20_000, "count": 1,
            "le_100_us": 0, "le_1000_us": 0, "le_5000_us": 0, "le_10000_us": 0,
            "le_50000_us": 1, "le_100000_us": 1, "le_1000000_us": 1, "le_10000000_us": 1,
        })
    );
    assert_eq!(events[6]["fields"]["kind"], "idle");
    assert_eq!(events[6]["fields"]["count"], 2);
    assert_eq!(events[6]["fields"]["sum_us"], deadline_us - 5_000);
}

#[tokio::test(start_paused = true)]
async fn fifo_sampler_has_fixed_entity_free_fields_and_live_seeded_peaks() {
    let mut delivery = Delivery::default();
    assert!(delivery.spawn_send_fifo_sampler().is_none());
    delivery.enable_send_fifo();
    let admission = delivery.admission();
    let output = Capture::default();
    let _subscriber = tracing::subscriber::set_default(output.subscriber());
    let reporter = delivery.spawn_send_fifo_sampler().unwrap();
    tokio::task::yield_now().await;

    let hot = Uuid::from_u128(1);
    let org = Uuid::new_v4();
    let other_org = Uuid::new_v4();
    let max_channel = u128::try_from(GLOBAL_QUEUE_CAP).unwrap();
    for (organization, channel, turns) in [(org, hot, 64), (other_org, hot, 4)]
        .into_iter()
        .chain((2..=max_channel).map(|id| (org, Uuid::from_u128(id), 1)))
        .chain([
            (org, hot, 1),
            (org, Uuid::from_u128(2), 4),
            (org, Uuid::from_u128(3), 16),
        ])
    {
        for _ in 0..turns {
            let mut waiter = admission.reserve_send(organization, channel).unwrap();
            let _work = delivery.handoff_writer(&mut waiter);
            drop(waiter.enter_channel().await.unwrap());
        }
    }

    let mut queued = admission.reserve_send(org, hot).unwrap();
    let _queued_work = delivery.handoff_writer(&mut queued);
    let mut cancelled = admission.reserve_send(org, hot).unwrap();
    let _cancelled_work = delivery.handoff_writer(&mut cancelled);
    drop(cancelled);
    assert!(output.events().is_empty());
    sleep(Duration::from_millis(1_001)).await;
    drop(queued);
    sleep(Duration::from_secs(1)).await;
    sleep(Duration::from_secs(1)).await;
    reporter.abort();

    let events = output.events();
    assert_eq!(events.len(), 21);
    for event in &events {
        assert_eq!(event["span"], json!({"name": "aggregates"}));
    }
    assert_eq!(
        events[0]["fields"],
        json!({
            "event": "send_fifo_depth", "version": 1, "sample_sequence": 1, "sample_elapsed_ms": 1000,
            "depth": 1, "depth_peak": 2, "active_channels": GLOBAL_QUEUE_CAP,
            "turns_total": GLOBAL_QUEUE_CAP + 88, "turns_max_channel": 65, "other_turns": 1,
            "channels_1_turn": GLOBAL_QUEUE_CAP - 4, "channels_2_to_4_turns": 1, "channels_5_to_16_turns": 1,
            "channels_17_to_64_turns": 1, "channels_over_64_turns": 1,
        })
    );
    let mut empty = json!({
        "event": "send_fifo_depth", "version": 1, "sample_sequence": 2, "sample_elapsed_ms": 1000,
        "depth": 0, "depth_peak": 1, "active_channels": 0, "turns_total": 0, "turns_max_channel": 0, "other_turns": 0,
        "channels_1_turn": 0, "channels_2_to_4_turns": 0, "channels_5_to_16_turns": 0,
        "channels_17_to_64_turns": 0, "channels_over_64_turns": 0,
    });
    assert_eq!(events[7]["fields"], empty);
    empty["sample_sequence"] = json!(3);
    empty["depth_peak"] = json!(0);
    assert_eq!(events[14]["fields"], empty);
}

#[test]
fn fifo_group_metrics_report_zero_yield_failed_hold_and_move_hold() {
    let mut sample = Sample::default();
    sample.record_group(0);
    sample.record_group(2);
    sample.record_fallback_commit();
    sample.record_hold(Duration::from_micros(3_000), Kind::Group);
    sample.record_hold(Duration::from_micros(1_000), Kind::Group);
    sample.record_hold(Duration::from_micros(2_000), Kind::Move);
    sample.record_idle(Duration::from_micros(8_000));

    let output = Capture::default();
    let _subscriber = tracing::subscriber::set_default(output.subscriber());
    sample.emit(1, 0, Duration::from_secs(1));
    let events = output.events();
    assert_eq!(events[1]["fields"]["fresh_0"], 1);
    assert_eq!(events[1]["fields"]["fresh_2"], 1);
    assert_eq!(events[1]["fields"]["fallback_fresh"], 1);
    for (index, kind, count, micros) in [
        (4, "group_hold", 2, 4_000),
        (5, "move_hold", 1, 2_000),
        (6, "idle", 1, 8_000),
    ] {
        assert_eq!(events[index]["fields"]["kind"], kind);
        assert_eq!(events[index]["fields"]["count"], count);
        assert_eq!(events[index]["fields"]["sum_us"], micros);
    }
}
