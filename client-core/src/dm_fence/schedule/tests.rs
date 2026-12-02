use super::*;
use crate::dm_fence::{Decision, DmFence, Entry, Input, RequestKind};

fn row(slot: Slot) -> Entry {
    Entry {
        slot,
        active: true,
        peer: 0,
        baseline: None,
    }
}

fn wake(fence: &mut DmFence, now: Token, lane: usize) -> Token {
    let result = fence.step(Input::Wake(now));
    assert_eq!(result.decision, Decision::Apply);
    assert_eq!(fence.schedule.lane, lane);
    result.ticket
}

fn accept(fence: &mut DmFence, id: Token, cursor: Token) -> Decision {
    fence
        .step(Input::Page {
            id,
            entries: &[],
            cursor,
            done: false,
        })
        .decision
}

fn demand(fence: &mut DmFence, periodic: bool, notice: bool) {
    fence.step(Input::Demand {
        replace: Some(&[]),
        periodic,
        notice,
    });
}

fn failure(fence: &mut DmFence, id: Token, now: Token, after: Token) {
    fence.step(Input::Failed {
        kind: RequestKind::List,
        id,
        terminal: false,
        retry: Some(Retry {
            now,
            after,
            draw: 1.0,
            refused: false,
        }),
    });
}

#[test]
fn only_a_current_result_advances_a_continuation() {
    let mut fence = DmFence::new(false);
    let initial = wake(&mut fence, 0.0, DELTA);
    assert_eq!(accept(&mut fence, initial, 10.0), Decision::Apply);
    demand(&mut fence, true, false);
    let stale = wake(&mut fence, 0.0, DELTA);
    demand(&mut fence, false, true);
    assert_eq!(accept(&mut fence, stale, 20.0), Decision::Stale);
    assert_eq!(fence.schedule.lanes[DELTA].cursor, 10.0);
    let coverage = wake(&mut fence, 0.0, COVERAGE);
    assert_eq!(accept(&mut fence, coverage, 50.0), Decision::Apply);
    let fresh = wake(&mut fence, 0.0, DELTA);
    assert_eq!(accept(&mut fence, fresh, 30.0), Decision::Apply);
    assert_eq!(accept(&mut fence, fresh, 40.0), Decision::Ignore);
    assert_eq!(fence.schedule.lanes[DELTA].cursor, 30.0);
    assert_eq!(fence.schedule.lanes[COVERAGE].cursor, 50.0);
}

#[test]
fn refusals_and_retries_spend_the_same_five_attempts_as_user_demands() {
    let mut fence = DmFence::new(false);
    fence.step(Input::Browse);
    fence.step(Input::Recover(7, false));
    for (i, lane) in [DELTA, COVERAGE, BROWSE, RECOVERY, BROWSE]
        .into_iter()
        .enumerate()
    {
        let now = 1000.0 * i as f64;
        let id = wake(&mut fence, now, lane);
        failure(&mut fence, id, now, 0.0);
    }
    assert_eq!(fence.schedule.budget, 0);
    assert_eq!(fence.step(Input::Wake(10_000.0)).decision, Decision::Ignore);
    assert_eq!(fence.next_wake(10_000.0), f64::INFINITY);
    demand(&mut fence, false, true);
    let extra = wake(&mut fence, 10_000.0, DELTA);
    failure(&mut fence, extra, 10_000.0, 0.0);
    assert_eq!(fence.schedule.budget, 0);
    demand(&mut fence, false, true);
    assert_eq!(fence.step(Input::Wake(20_000.0)).decision, Decision::Ignore);
}

#[test]
fn retries_preserve_retry_after_and_cap_exponential_jitter() {
    let mut fence = DmFence::new(false);
    let mut now = 0.0;
    for delay in [
        1000.0, 2000.0, 4000.0, 8000.0, 16_000.0, 30_000.0, 30_000.0, 60_000.0,
    ] {
        demand(&mut fence, true, false);
        let id = wake(&mut fence, now, DELTA);
        failure(
            &mut fence,
            id,
            now,
            if delay == 60_000.0 { delay } else { 0.0 },
        );
        now += delay;
        assert_eq!(fence.schedule.lanes[DELTA].retry_at, now);
        let coverage = wake(&mut fence, now - 1.0, COVERAGE);
        accept(&mut fence, coverage, 0.0);
        assert_eq!(fence.next_wake(now - 1.0), f64::INFINITY);
        assert_eq!(fence.schedule.status, 2);
        demand(&mut fence, false, true);
        assert_eq!(fence.next_wake(now - 1.0), now);
        assert_eq!(
            fence.step(Input::Wake(now - 1.0)).decision,
            Decision::Ignore
        );
    }
}

fn open(fence: &mut DmFence, slot: Slot) {
    let id = fence.step(Input::Start(RequestKind::Open)).ticket;
    fence.step(Input::Opened {
        id,
        entry: row(slot),
        renewed: false,
    });
}

fn first_batch(fence: &mut DmFence) {
    for slot in 1..=52 {
        open(fence, slot);
    }
    for lane in [DELTA, COVERAGE] {
        let id = wake(fence, 0.0, lane);
        accept(fence, id, 0.0);
    }
    let id = wake(fence, 0.0, HELD);
    assert_eq!(fence.schedule.batch, (1..=50).collect::<Vec<_>>());
    let entries = (1..=50).map(row).collect::<Vec<_>>();
    fence.step(Input::Page {
        id,
        entries: &entries,
        cursor: 0.0,
        done: true,
    });
}

#[test]
fn a_frozen_held_round_excludes_late_ids() {
    let mut fence = DmFence::new(false);
    first_batch(&mut fence);
    open(&mut fence, 53);
    wake(&mut fence, 0.0, HELD);
    assert_eq!(fence.schedule.batch, [51, 52]);
}

#[test]
fn revocation_removes_a_frozen_id_from_the_next_request() {
    let mut fence = DmFence::new(false);
    first_batch(&mut fence);
    let dropped = fence.step(Input::Access {
        slot: 51,
        revoked: true,
    });
    assert_eq!(dropped.changes, [Effect::Drop(51)]);
    wake(&mut fence, 0.0, HELD);
    assert_eq!(fence.schedule.batch, [52]);
}
