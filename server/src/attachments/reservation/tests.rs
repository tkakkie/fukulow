use super::*;

const MONTH_US: i64 = 30 * 24 * 60 * 60 * MICROS_PER_SECOND;

fn clock(now_us: i64) -> Clock {
    let month = now_us.div_euclid(MONTH_US);
    Clock {
        now_us,
        month,
        month_start_us: month * MONTH_US,
        next_start_us: (month + 1) * MONTH_US,
    }
}

fn empty() -> Usage {
    Usage {
        usage_month: None,
        previous_spent: 0,
        spent: 0,
        next_spent: 0,
        bucket_microtokens: None,
        bucket_stamp_us: None,
        resync_required: false,
    }
}

#[test]
fn month_window_truncates_older_blocks_and_charges_both_months() {
    let limits = Limits::new(10, 30, 0).unwrap();
    let counter = Counter::ClassA;
    let minute = 60 * MICROS_PER_SECOND;
    let (usage, life) = empty()
        .reserve(clock(MONTH_US - 16 * minute), counter, 1, limits)
        .unwrap();
    assert_eq!(life, Duration::from_secs(60));
    assert_eq!((usage.spent, usage.next_spent), (1, 0));
    let (usage, life) = empty()
        .reserve(clock(MONTH_US - minute), counter, 1, limits)
        .unwrap();
    assert_eq!(life, Duration::from_secs(300));
    assert_eq!((usage.spent, usage.next_spent), (1, 1));

    let (usage, life) = empty()
        .reserve(clock(MONTH_US - WINDOW_US - 1), counter, 2, limits)
        .unwrap();
    assert_eq!(life, Duration::from_micros(1));
    assert_eq!((usage.spent, usage.next_spent), (2, 0));

    let (usage, life) = usage
        .reserve(clock(MONTH_US - WINDOW_US), counter, 3, limits)
        .unwrap();
    assert_eq!(life, Duration::from_secs(300));
    assert_eq!((usage.spent, usage.next_spent), (5, 3));

    let (usage, life) = usage.reserve(clock(MONTH_US), counter, 5, limits).unwrap();
    assert_eq!(life, Duration::from_secs(300));
    assert_eq!((usage.previous_spent, usage.spent), (10, 8));
    assert!(
        usage
            .reserve(clock(MONTH_US + WINDOW_US - 1), counter, 1, limits)
            .is_none()
    );
    assert!(
        usage
            .reserve(clock(MONTH_US - 1), counter, 1, limits)
            .is_none()
    );

    let (usage, _) = usage
        .reserve(clock(MONTH_US + WINDOW_US), counter, 1, limits)
        .unwrap();
    assert_eq!(
        (usage.previous_spent, usage.spent, usage.next_spent),
        (10, 9, 0)
    );

    let (usage, _) = usage
        .reserve(clock(3 * MONTH_US + WINDOW_US), counter, 1, limits)
        .unwrap();
    assert_eq!(
        (usage.previous_spent, usage.spent, usage.next_spent),
        (0, 1, 0)
    );
}

#[test]
fn each_adjacent_month_cap_is_enforced() {
    let limits = Limits::new(5, 30, 0).unwrap();
    let usage = Usage {
        usage_month: Some(0),
        next_spent: 5,
        ..empty()
    };
    assert!(
        usage
            .reserve(clock(MONTH_US - 1), Counter::ClassB, 1, limits)
            .is_none()
    );
}

#[test]
fn storage_counts_once_and_carries_spend_across_months() {
    let limits = Limits::new(5, 10, 0).unwrap();
    let counter = Counter::Storage;
    let (usage, _) = empty()
        .reserve(clock(MONTH_US - 1), counter, 3, limits)
        .unwrap();
    let (usage, _) = usage.reserve(clock(MONTH_US), counter, 2, limits).unwrap();
    assert_eq!(
        (
            usage.usage_month,
            usage.previous_spent,
            usage.spent,
            usage.next_spent
        ),
        (None, 0, 5, 0)
    );
    assert!(
        usage
            .reserve(clock(2 * MONTH_US), counter, 1, limits)
            .is_none()
    );
}

#[test]
fn bucket_clamps_refill_and_keeps_its_stamp_when_clock_rewinds() {
    let limits = Limits::new(100, 2, 2).unwrap();
    let counter = Counter::Storage;
    let second = MICROS_PER_SECOND;
    let (usage, _) = empty().reserve(clock(second), counter, 1, limits).unwrap();
    let (usage, _) = usage.reserve(clock(0), counter, 1, limits).unwrap();
    assert_eq!(usage.bucket_stamp_us, Some(second));
    assert_eq!(usage.bucket_microtokens, Some(0));
    assert!(
        usage
            .reserve(clock(second + 499_999), counter, 1, limits)
            .is_none()
    );
    let (usage, _) = usage
        .reserve(clock(second + 500_000), counter, 1, limits)
        .unwrap();
    assert_eq!(usage.bucket_microtokens, Some(0));
    let (usage, _) = usage
        .reserve(clock(100 * second), counter, 1, limits)
        .unwrap();
    assert_eq!(usage.bucket_microtokens, Some(second));
}

#[test]
fn bucket_refill_clamps_extreme_elapsed_time_and_rate_to_burst() {
    let limits = Limits::new(10, 2, i64::MAX).unwrap();
    let now_us = i64::MAX - 2 * MONTH_US;
    let usage = Usage {
        bucket_microtokens: Some(MICROS_PER_SECOND),
        bucket_stamp_us: Some(i64::MIN),
        ..empty()
    };
    let (usage, _) = usage
        .reserve(clock(now_us), Counter::Storage, 1, limits)
        .unwrap();
    assert_eq!(usage.bucket_microtokens, Some(MICROS_PER_SECOND));
    assert_eq!(usage.bucket_stamp_us, Some(now_us));
}
