use super::{DmFenceInput as Code, decode};

fn accepts(code: Code, fields: &[f64]) -> bool {
    decode(code, fields, &mut Vec::new(), &mut Vec::new()).is_ok()
}

const UNSAFE: f64 = 9_007_199_254_740_992.0;
const ENTRY: [f64; 8] = [1.0, 1.0, 0.0, 10.0, 2.0, 8.0, 8.0, 2.0];

#[test]
fn rejects_malformed_demands() {
    let mut demand = vec![1.0, 1.0, 0.0];
    demand.extend([1.0; 200]);
    assert!(accepts(Code::Demand, &demand));
    demand.push(1.0);
    assert!(!accepts(Code::Demand, &demand));
    assert!(!accepts(Code::Demand, &[0.0, 0.0, 0.0, 1.0]));
    assert!(!accepts(Code::Demand, &[1.0, 0.0, 0.0, 0.0]));
    for field in 0..3 {
        let mut flags = [0.0; 3];
        flags[field] = 2.0;
        assert!(!accepts(Code::Demand, &flags));
    }
}

#[test]
fn rejects_malformed_wake_browse_recovery_and_view() {
    assert!(accepts(Code::Wake, &[1.0]));
    assert!(accepts(Code::Browse, &[]));
    assert!(accepts(Code::View, &[]));
    assert!(accepts(Code::Recover, &[1.0, 1.0]));
    assert!(!accepts(Code::Wake, &[]));
    assert!(!accepts(Code::Browse, &[0.0]));
    assert!(!accepts(Code::View, &[0.0]));
    assert!(!accepts(Code::Recover, &[1.0]));
    for invalid in [f64::NAN, -1.0, 0.5, UNSAFE] {
        assert!(!accepts(Code::Wake, &[invalid]));
        assert!(!accepts(Code::Recover, &[invalid, 1.0]));
        assert!(!accepts(Code::Recover, &[1.0, invalid]));
    }
    assert!(!accepts(Code::Recover, &[0.0, 0.0]));
}

#[test]
fn rejects_out_of_range_page_lengths() {
    let mut page = vec![1.0, 50.0, 0.0];
    for _ in 0..50 {
        page.extend(ENTRY);
    }
    assert!(accepts(Code::Page, &page));
    assert!(!accepts(Code::Page, &page[..page.len() - 1]));
    page.extend(ENTRY);
    assert!(!accepts(Code::Page, &page));
    assert!(!accepts(Code::Opened, &[1.0, 0.0, 0.0]));
}

#[test]
fn rejects_invalid_tokens_and_zero_request_ids() {
    for invalid in [f64::NAN, 0.5, -1.0, UNSAFE] {
        assert!(!accepts(Code::Page, &[invalid, 0.0, 0.0]));
        assert!(!accepts(Code::Page, &[1.0, invalid, 0.0]));
        assert!(!accepts(Code::Page, &[1.0, 0.0, invalid]));
    }
    assert!(!accepts(Code::Page, &[0.0, 0.0, 0.0]));
    assert!(!accepts(Code::OpenFailed, &[0.0, 0.0]));
}

#[test]
fn rejects_malformed_retry_inputs() {
    let valid = [1.0, 0.0, 0.0, 1.0, 1200.0, 0.5];
    assert!(accepts(Code::ListFailed, &valid));
    assert!(!accepts(Code::ListFailed, &valid[..5]));
    for field in 0..valid.len() {
        for invalid in [f64::NAN, -1.0, UNSAFE] {
            let mut fields = valid;
            fields[field] = invalid;
            assert!(!accepts(Code::ListFailed, &fields));
        }
    }
    for (field, invalid) in [(0, 0.0), (1, 2.0), (2, 2.0), (3, 1.5), (4, 1.5), (5, 1.5)] {
        let mut fields = valid;
        fields[field] = invalid;
        assert!(!accepts(Code::ListFailed, &fields));
    }
}

#[test]
fn rejects_invalid_flags() {
    for invalid in [f64::NAN, 0.5, -1.0, 2.0] {
        assert!(!accepts(Code::Access, &[1.0, invalid]));
        assert!(!accepts(Code::OpenFailed, &[1.0, invalid]));
    }
    assert!(!accepts(Code::PeerRefusal, &[1.0, 0.0]));
}

#[test]
fn rejects_invalid_opened_requests() {
    let opened = |id: f64, renewed: f64| {
        let mut fields = vec![id, renewed];
        fields.extend(ENTRY);
        fields
    };
    assert!(accepts(Code::Opened, &opened(1.0, 1.0)));
    for invalid in [0.0, f64::NAN, 0.5, -1.0, UNSAFE] {
        assert!(!accepts(Code::Opened, &opened(invalid, 0.0)));
    }
    for invalid in [f64::NAN, 0.5, -1.0, 2.0] {
        assert!(!accepts(Code::Opened, &opened(1.0, invalid)));
    }
    let mut fields = opened(1.0, 0.0);
    fields[4] = 1.0; // Peer matching is page-only.
    assert!(!accepts(Code::Opened, &fields));
    fields[4] = 0.0;
    fields[5..].copy_from_slice(&[-1.0, 0.0, 0.0, 0.0, 0.0]);
    assert!(!accepts(Code::Opened, &fields));
}

#[test]
fn rejects_invalid_slots_and_selection() {
    assert!(accepts(Code::Select, &[0.0]));
    assert!(accepts(Code::Select, &[1.0]));
    for invalid in [f64::NAN, 0.5, -1.0, f64::INFINITY, UNSAFE] {
        assert!(!accepts(Code::Select, &[invalid]));
        let mut page = vec![1.0, 1.0, 0.0];
        page.extend(ENTRY);
        page[5] = invalid;
        assert!(!accepts(Code::Page, &page));
    }
    assert!(!accepts(Code::Access, &[0.0, 0.0]));
    let mut fields = vec![1.0, 0.0];
    fields.extend(ENTRY);
    fields[2] = 0.0;
    assert!(!accepts(Code::Opened, &fields));
}

#[test]
fn rejects_malformed_or_unsafe_baselines() {
    let mut page = vec![1.0, 1.0, 0.0];
    page.extend(ENTRY);
    page[6..11].copy_from_slice(&[-1.0, 0.0, 0.0, 0.0, 0.0]);
    assert!(accepts(Code::Page, &page));
    page[10] = 1.0;
    assert!(!accepts(Code::Page, &page));
    for field in 6..11 {
        let mut fields = vec![1.0, 1.0, 0.0];
        fields.extend(ENTRY);
        fields[field] = UNSAFE;
        assert!(!accepts(Code::Page, &fields));
    }
}
