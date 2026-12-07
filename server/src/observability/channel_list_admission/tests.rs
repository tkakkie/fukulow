use super::*;
use crate::observability::tests::Capture;
use serde_json::json;
use tracing::instrument::WithSubscriber;

#[tokio::test(start_paused = true)]
async fn channel_list_admission_has_fixed_fields_and_live_seeded_peaks() {
    let output = Capture::default();
    let mut stats = Stats::default();
    let mut cuts = 0;
    let report = report_periodically(move || {
        cuts += 1;
        if cuts == 1 {
            stats.admit_immediately(3);
            stats.observe_waiting(4);
            stats.admitted_after_wait = 1;
            stats.cancelled_waiters = 1;
            stats.granted_then_dropped = 1;
            stats.expired = 1;
            for micros in [100, 101, 5_000_001, 1_000_000] {
                stats.record_wait(Duration::from_micros(micros));
            }
        }
        stats.cut(2, 1)
    });
    let reporter = tokio::spawn(report.with_subscriber(output.subscriber()));
    tokio::task::yield_now().await;
    assert!(output.events().is_empty());
    tokio::time::sleep(Duration::from_millis(1_001)).await;
    tokio::time::sleep(INTERVAL).await;
    reporter.abort();
    let events = output.events();
    assert_eq!(events.len(), 2);
    let mut fields = json!({
        "event": "channel_list_admission", "version": 1, "interval_ms": 1000,
        "sample_sequence": 1, "sample_elapsed_ms": 1000,
        "running_peak": 3, "waiting_peak": 4, "admitted_immediate": 1, "admitted_after_wait": 1,
        "cancelled_waiters": 1, "granted_then_dropped": 1, "expired": 1,
        "wait_le_100_us": 1, "wait_le_500_us": 2, "wait_le_1000_us": 2,
        "wait_le_5000_us": 2, "wait_le_10000_us": 2, "wait_le_25000_us": 2,
        "wait_le_50000_us": 2, "wait_le_100000_us": 2, "wait_le_500000_us": 2,
        "wait_le_1000000_us": 3, "wait_le_5000000_us": 3, "wait_count": 4,
    });
    assert_eq!(events[0]["fields"], fields);
    fields["sample_sequence"] = json!(2);
    fields["running_peak"] = json!(2);
    fields["waiting_peak"] = json!(1);
    assert_eq!(events[1]["fields"], fields);
}
