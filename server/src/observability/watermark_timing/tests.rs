use super::*;

#[test]
fn watermark_histogram_edges_and_snapshot() {
    assert_eq!(bucket(Duration::ZERO), 0);
    for (index, edge) in EDGES_NS
        .iter()
        .copied()
        .map(u64::from)
        .chain([5_000_000_000])
        .enumerate()
    {
        assert_eq!(bucket(Duration::from_nanos(edge)), index);
        assert_eq!(bucket(Duration::from_nanos(edge + 1)), index + 1);
    }
    assert_eq!(bucket(Duration::MAX), BUCKETS - 1);
    let bins = Bins::new();
    assert_eq!(bins.snapshot(), "[]");
    bins.0[503].store(3, Relaxed);
    bins.0[1].store(4, Relaxed);
    assert_eq!(bins.snapshot(), "[1,4,503,3]");
    bins.0[1].fetch_add(1, Relaxed);
    assert_eq!(bins.snapshot(), "[1,5,503,3]");
    assert_eq!(bins.snapshot(), "[1,5,503,3]");
}
