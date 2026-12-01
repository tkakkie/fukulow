use super::*;
use crate::database::stats::Stats;
use std::sync::Barrier;

#[test]
fn pool_peak_cut_preserves_live_counts() {
    let stats = Stats::new();
    let peaks = &stats.peaks;
    assert!(peaks.enter());
    assert!(peaks.convert());
    assert!(peaks.enter());
    assert_eq!(peaks.cut().checkout_peak(), 1);

    let align = Barrier::new(2);
    let done = Barrier::new(2);
    let mut rounds = Vec::new();
    std::thread::scope(|threads| {
        threads.spawn(|| {
            for _ in 0..32 {
                align.wait();
                assert!(peaks.enter());
                assert!(peaks.convert());
                peaks.leave_checkout();
                done.wait();
            }
        });
        for _ in 0..32 {
            let mut first = true;
            let (old, _) = peaks.update(
                |old| {
                    if std::mem::take(&mut first) {
                        align.wait();
                        done.wait();
                    }
                    (seed(old), false)
                },
                || {},
            );
            let counts = Counts(old);
            let live = peaks.current();
            rounds.push((
                counts.waiting_peak(),
                counts.checkout_peak(),
                live.waiting_peak(),
                live.checkout_peak(),
            ));
        }
    });
    assert_eq!(rounds, vec![(2, 2, 1, 1); 32]);
    peaks.leave_wait();
    peaks.leave_checkout();
    assert_eq!(
        (peaks.current().waiting(), peaks.current().checkout()),
        (0, 0)
    );
    assert_eq!(peaks.cut().checkout_peak(), 1);
    assert_eq!(peaks.cut().checkout_peak(), 0);

    let legacy = stats.wait();
    peaks.0.store(WAIT_MAX - 1, Relaxed);
    assert!(peaks.enter());
    assert!(!peaks.enter());
    assert!(!peaks.convert());
    assert_eq!(stats.waiting.load(Relaxed), 1);
    assert_eq!(peaks.current().waiting(), WAIT_MAX - 1);
    assert!(!peaks.cut().valid());
    assert!(!peaks.enter());
    drop(legacy);
    assert_eq!(stats.waiting.load(Relaxed), 0);
}
