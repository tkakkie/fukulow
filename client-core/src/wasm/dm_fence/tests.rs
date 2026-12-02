use super::{DRAW_SCALE, DmFenceInput as Code, decode};
use crate::dm_fence::{Input, MAX_TOKEN, Slot};

fn accepts(code: Code, fields: &[f64]) -> bool {
    decode(code, fields, &mut Vec::new(), &mut Vec::new()).is_ok()
}

const UNSAFE: f64 = 9_007_199_254_740_992.0;
const SLOT_OVERFLOW: f64 = Slot::MAX as f64 + 1.0;
const ENTRY: [f64; 8] = [1.0, 1.0, 0.0, 10.0, 2.0, 8.0, 8.0, 2.0];
const INVALID_TOKEN: [f64; 5] = [f64::NAN, f64::INFINITY, -1.0, 0.5, UNSAFE];
const INVALID_ID: [f64; 6] = [0.0, f64::NAN, f64::INFINITY, -1.0, 0.5, UNSAFE];
const INVALID_FLAG: [f64; 6] = [2.0, f64::NAN, f64::INFINITY, -1.0, 0.5, UNSAFE];

#[test]
fn rejects_malformed_demands() {
    let mut demand = vec![1.0, 1.0, 0.0];
    demand.extend([1.0; 200]);
    assert!(accepts(Code::Demand, &demand));
    demand.push(1.0);
    assert!(!accepts(Code::Demand, &demand));
    assert!(!accepts(Code::Demand, &[0.0, 0.0, 0.0, 1.0]));
    assert!(!accepts(Code::Demand, &[1.0, 0.0]));
    for invalid in INVALID_ID.into_iter().chain([SLOT_OVERFLOW]) {
        assert!(!accepts(Code::Demand, &[1.0, 0.0, 0.0, invalid]));
    }
    for field in 0..3 {
        for invalid in INVALID_FLAG {
            let mut flags = [0.0; 3];
            flags[field] = invalid;
            assert!(!accepts(Code::Demand, &flags));
        }
    }
}

#[test]
fn rejects_malformed_wake_browse_recovery_and_view() {
    assert!(accepts(Code::Wake, &[0.0]));
    assert!(accepts(Code::Wake, &[MAX_TOKEN]));
    assert!(accepts(Code::Recover, &[1.0, 1.0]));
    assert!(!accepts(Code::Wake, &[]));
    assert!(!accepts(Code::Recover, &[1.0]));
    for invalid in INVALID_TOKEN {
        assert!(!accepts(Code::Wake, &[invalid]));
    }
    for invalid in INVALID_ID.into_iter().chain([SLOT_OVERFLOW]) {
        assert!(!accepts(Code::Recover, &[invalid, 1.0]));
    }
    for invalid in INVALID_FLAG {
        assert!(!accepts(Code::Recover, &[1.0, invalid]));
    }
    for code in [
        Code::Browse,
        Code::View,
        Code::Pause,
        Code::Resume,
        Code::Close,
        Code::Reset,
        Code::StartOpen,
    ] {
        assert!(accepts(code, &[]));
        assert!(!accepts(code, &[0.0]));
    }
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
    for invalid in INVALID_ID {
        assert!(!accepts(Code::Page, &[invalid, 0.0, 0.0]));
        assert!(!accepts(Code::OpenFailed, &[invalid, 0.0]));
        assert!(!accepts(
            Code::ListFailed,
            &[invalid, 0.0, 0.0, 0.0, 0.0, 0.0]
        ));
    }
    for invalid in INVALID_TOKEN {
        assert!(!accepts(Code::Page, &[1.0, invalid, 0.0]));
    }
    for invalid in INVALID_FLAG {
        assert!(!accepts(Code::Page, &[1.0, 0.0, invalid]));
    }
    assert!(accepts(Code::Page, &[MAX_TOKEN, MAX_TOKEN, 1.0]));
}

#[test]
fn rejects_malformed_retry_inputs() {
    let valid = [1.0, 0.0, 0.0, 1.0, 1200.0, DRAW_SCALE / 2.0];
    assert!(matches!(
        decode(Code::ListFailed, &valid, &mut Vec::new(), &mut Vec::new()),
        Ok(Input::Failed { retry: Some(retry), .. }) if retry.draw == 0.5
    ));
    assert!(!accepts(Code::ListFailed, &valid[..5]));
    for (field, invalid_values) in [
        (1, &INVALID_FLAG[..]),
        (2, &INVALID_FLAG[..]),
        (3, &INVALID_TOKEN[..]),
        (4, &INVALID_TOKEN[..]),
        (5, &INVALID_TOKEN[..]),
    ] {
        for &invalid in invalid_values {
            let mut fields = valid;
            fields[field] = invalid;
            assert!(!accepts(Code::ListFailed, &fields));
        }
    }
    let mut fields = valid;
    fields[5] = DRAW_SCALE;
    assert!(accepts(Code::ListFailed, &fields));
    fields[5] += 1.0;
    assert!(!accepts(Code::ListFailed, &fields));
}

#[test]
fn rejects_invalid_flags() {
    for invalid in INVALID_FLAG {
        assert!(!accepts(Code::Access, &[1.0, invalid]));
        assert!(!accepts(Code::OpenFailed, &[1.0, invalid]));
        let mut page = vec![1.0, 0.0, 0.0];
        page.extend(ENTRY);
        page[4] = invalid;
        assert!(!accepts(Code::Page, &page));
    }
    for invalid in INVALID_ID.into_iter().chain([3.0]) {
        assert!(!accepts(Code::PeerRefusal, &[1.0, invalid]));
    }
}

#[test]
fn rejects_invalid_opened_requests() {
    let opened = |id: f64, renewed: f64| {
        let mut fields = vec![id, renewed];
        fields.extend(ENTRY);
        fields
    };
    assert!(accepts(Code::Opened, &opened(1.0, 1.0)));
    for invalid in INVALID_ID {
        assert!(!accepts(Code::Opened, &opened(invalid, 0.0)));
    }
    for invalid in INVALID_FLAG {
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
    for invalid in INVALID_TOKEN.into_iter().chain([SLOT_OVERFLOW]) {
        assert!(!accepts(Code::Select, &[invalid]));
        let mut page = vec![1.0, 1.0, 0.0];
        page.extend(ENTRY);
        page[5] = invalid;
        assert!(!accepts(Code::Page, &page));
    }
    for invalid in INVALID_ID.into_iter().chain([SLOT_OVERFLOW]) {
        assert!(!accepts(Code::Access, &[invalid, 0.0]));
        assert!(!accepts(Code::PeerRefusal, &[invalid, 1.0]));
        let mut opened = vec![1.0, 0.0];
        opened.extend(ENTRY);
        opened[2] = invalid;
        assert!(!accepts(Code::Opened, &opened));
        let mut page = vec![1.0, 1.0, 0.0];
        page.extend(ENTRY);
        page[3] = invalid;
        assert!(!accepts(Code::Page, &page));
    }
    assert!(accepts(Code::Recover, &[f64::from(Slot::MAX), 0.0]));
}

#[test]
fn rejects_malformed_or_unsafe_baselines() {
    let mut page = vec![1.0, 1.0, 0.0];
    page.extend(ENTRY);
    page[6..11].copy_from_slice(&[-1.0, 0.0, 0.0, 0.0, 0.0]);
    assert!(accepts(Code::Page, &page));
    for field in 6..11 {
        for invalid in INVALID_TOKEN {
            let mut fields = vec![1.0, 1.0, 0.0];
            fields.extend(ENTRY);
            fields[field] = invalid;
            assert!(!accepts(Code::Page, &fields));
        }
    }
    for field in 7..11 {
        for invalid in [1.0, 0.5, UNSAFE] {
            let mut fields = page.clone();
            fields[field] = invalid;
            assert!(!accepts(Code::Page, &fields));
        }
    }
}
