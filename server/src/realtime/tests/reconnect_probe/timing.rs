use serde_json::{Value, json};

use super::fixture::watermark_timing;

// The #1302 snapshot encodes pairs of flat bin index and cumulative count.
pub(super) fn work_since(before: Option<Vec<u64>>) -> Value {
    let Some((before, after)) = before.zip(watermark_timing()) else {
        return Value::Null;
    };
    const BOUNDS_US: [u64; 13] = [
        10, 50, 100, 500, 1000, 5000, 10000, 25000, 50000, 100000, 500000, 1000000, 5000000,
    ];
    const BUCKETS: usize = BOUNDS_US.len() + 1;
    let mut bins = [[0_u64; BUCKETS]; 12];
    for (snapshot, add) in [(after, true), (before, false)] {
        for &[index, count] in snapshot.as_chunks::<2>().0 {
            let series = index as usize / BUCKETS;
            if let Some(row) = series
                .checked_sub(24)
                .and_then(|series| bins.get_mut(series))
            {
                let bin = &mut row[index as usize % BUCKETS];
                if add {
                    *bin += count;
                } else {
                    *bin -= count;
                }
            }
        }
    }
    let stage = |start: usize| {
        json!({
            "ok": bins[start],
            "error": bins[start + 1],
            "cancelled": bins[start + 2],
        })
    };
    json!({
        "finite_upper_bounds_us": BOUNDS_US,
        "last_bucket": "overflow",
        "initial": {"pool_acquire": stage(0), "sql_work": stage(3)},
        "confirmation": {"pool_acquire": stage(6), "sql_work": stage(9)},
    })
}
