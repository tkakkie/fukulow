use super::{DmFenceInput as Code, decode};

fn accepts(code: Code, fields: &[f64]) -> bool {
    decode(code, fields, &mut Vec::new(), &mut Vec::new()).is_ok()
}

const ENTRY: [f64; 8] = [1.0, 1.0, 0.0, 10.0, 2.0, 8.0, 8.0, 2.0];

#[test]
fn rejects_out_of_range_counts_and_mismatched_lengths() {
    assert!(!accepts(Code::Boundary, &[1.0; 201]));
    assert!(accepts(Code::Boundary, &[1.0; 200]));
    let mut page = vec![1.0, 50.0];
    for _ in 0..50 {
        page.extend(ENTRY);
    }
    assert!(!accepts(Code::Page, &page[..page.len() - 1]));
    page.extend([1.0; 50]);
    assert!(accepts(Code::Page, &page));
    page.push(1.0);
    assert!(!accepts(Code::Page, &page));
    page[1] = 51.0;
    assert!(!accepts(Code::Page, &page));
    assert!(!accepts(Code::Opened, &[1.0, 0.0, 0.0]));
}

#[test]
fn rejects_invalid_tokens_and_zero_request_ids() {
    for invalid in [f64::NAN, 0.5, -1.0, 9_007_199_254_740_992.0] {
        assert!(!accepts(Code::Page, &[invalid, 0.0]));
        assert!(!accepts(Code::Page, &[1.0, invalid]));
        assert!(!accepts(Code::Page, &[1.0, 0.0, invalid]));
    }
    assert!(!accepts(Code::Page, &[0.0, 0.0]));
    assert!(!accepts(Code::ListFailed, &[0.0, 0.0]));
    assert!(!accepts(Code::OpenFailed, &[0.0, 0.0]));
}

#[test]
fn rejects_invalid_flags() {
    for invalid in [f64::NAN, 0.5, -1.0, 2.0] {
        assert!(!accepts(Code::Access, &[1.0, invalid]));
        assert!(!accepts(Code::ListFailed, &[1.0, invalid]));
        assert!(!accepts(Code::OpenFailed, &[1.0, invalid]));
    }
    assert!(!accepts(Code::PeerRefusal, &[1.0, 0.0]));
}

#[test]
fn rejects_malformed_row_snapshots() {
    let mut fields = vec![1.0, 0.0];
    fields.extend(ENTRY);
    assert!(accepts(Code::Opened, &fields));
    fields[4] = 1.0; // Recovery is page-only.
    assert!(!accepts(Code::Opened, &fields));
    fields[4] = 0.0;
    fields[5] = -1.0;
    assert!(!accepts(Code::Opened, &fields));
    fields[5] = 10.0;
    fields[9] = f64::INFINITY;
    fields[1] = 1.0;
    assert!(!accepts(Code::Page, &fields));
}

#[test]
fn rejects_invalid_opened_requests() {
    let opened = |id: f64, renewed: f64| {
        let mut fields = vec![id, renewed];
        fields.extend(ENTRY);
        fields
    };
    assert!(accepts(Code::Opened, &opened(1.0, 1.0)));
    for invalid in [0.0, f64::NAN, 0.5, -1.0, 9_007_199_254_740_992.0] {
        assert!(!accepts(Code::Opened, &opened(invalid, 0.0)));
    }
    for invalid in [f64::NAN, 0.5, -1.0, 2.0] {
        assert!(!accepts(Code::Opened, &opened(1.0, invalid)));
    }
}

#[test]
fn rejects_invalid_slots_and_selection() {
    assert!(accepts(Code::Select, &[0.0]));
    assert!(accepts(Code::Select, &[1.0]));
    for invalid in [f64::NAN, 0.5, -1.0, f64::INFINITY] {
        assert!(!accepts(Code::Select, &[invalid]));
    }
    assert!(!accepts(Code::Access, &[0.0, 0.0]));
    assert!(!accepts(Code::Boundary, &[0.0]));
    let mut fields = vec![1.0, 0.0];
    fields.extend(ENTRY);
    fields[2] = 0.0;
    assert!(!accepts(Code::Opened, &fields));
}

#[test]
fn rejects_malformed_or_unsafe_baselines() {
    let mut page = vec![1.0, 1.0];
    page.extend(ENTRY);
    page[5..10].copy_from_slice(&[-1.0, 0.0, 0.0, 0.0, 0.0]);
    assert!(accepts(Code::Page, &page)); // An absent baseline.
    page[9] = 1.0; // An absent baseline cannot carry counts.
    assert!(!accepts(Code::Page, &page));
    for field in 5..10 {
        let mut fields = vec![1.0, 1.0];
        fields.extend(ENTRY);
        fields[field] = 9_007_199_254_740_992.0;
        assert!(!accepts(Code::Page, &fields));
    }
}
