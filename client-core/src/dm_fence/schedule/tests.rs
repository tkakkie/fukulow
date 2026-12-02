use super::*;
use crate::dm_fence::{Baseline, Block, Decision, DmFence, Entry, Input, RequestKind};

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

#[test]
fn retry_jitter_ranges_from_half_cap_to_three_quarters_at_the_midpoint() {
    for (draw, fraction) in [(0.0, 0.5), (0.5, 0.75)] {
        let mut fence = DmFence::new(false);
        let mut now = 1_000.0;
        for (attempt, cap) in [
            1_000.0, 2_000.0, 4_000.0, 8_000.0, 16_000.0, 30_000.0, 30_000.0,
        ]
        .into_iter()
        .enumerate()
        {
            demand(&mut fence, true, false);
            let id = wake(&mut fence, now, DELTA);
            let result = fence.step(Input::Failed {
                kind: RequestKind::List,
                id,
                terminal: false,
                retry: Some(Retry {
                    now,
                    after: 0.0,
                    draw,
                    refused: false,
                }),
            });
            assert_eq!(result.decision, Decision::Apply);
            let expected = now + fraction * cap;
            assert_eq!(
                fence.schedule.lanes[DELTA].retry_at, expected,
                "attempt {attempt}, draw {draw}"
            );
            now = expected;
        }
    }
}

#[test]
fn held_round_wakes_only_with_retained_rows_and_an_eligible_lane() {
    let now = 1_000.0;
    for entries in [&[][..], &[row(1)][..]] {
        let mut fence = DmFence::new(false);
        for (lane, entries) in [(DELTA, entries), (COVERAGE, &[][..])] {
            let id = wake(&mut fence, now, lane);
            let page = fence.step(Input::Page {
                id,
                entries,
                cursor: 1.0,
                done: true,
            });
            assert_eq!(page.decision, Decision::Apply);
        }
        if entries.is_empty() {
            assert_eq!(fence.next_wake(now), f64::INFINITY);
            continue;
        }

        assert_eq!(fence.next_wake(now), now);
        let id = wake(&mut fence, now, HELD);
        assert_eq!(fence.schedule.batch, [1]);
        let refusal = fence.step(Input::Failed {
            kind: RequestKind::List,
            id,
            terminal: false,
            retry: Some(Retry {
                now,
                after: 0.0,
                draw: 0.0,
                refused: true,
            }),
        });
        assert_eq!(refusal.decision, Decision::Apply);
        assert_ne!(fence.schedule.flags() & (STOPPED << HELD), 0);
        assert_eq!(fence.next_wake(now), f64::INFINITY);
    }
}

fn open(fence: &mut DmFence, slot: Slot) {
    let id = fence.step(Input::StartOpen).ticket;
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

#[test]
fn a_notice_during_delta_preserves_one_extra_attempt_until_o5() {
    let mut fence = DmFence::new(false);
    let delta = wake(&mut fence, 0.0, DELTA);
    fence.step(Input::Demand {
        replace: None,
        periodic: false,
        notice: true,
    });
    assert_eq!(fence.schedule.notice, 1);
    assert!(fence.schedule.queued);
    assert_eq!(accept(&mut fence, delta, 10.0), Decision::Apply);
    let coverage = wake(&mut fence, 0.0, COVERAGE);
    accept(&mut fence, coverage, 20.0);
    assert_eq!(fence.next_wake(0.0), 0.0);
    let extra = wake(&mut fence, 0.0, DELTA);
    assert_eq!(fence.schedule.notice, 2);
    assert_eq!(fence.schedule.budget, 3);
    assert!(!fence.schedule.queued);
    accept(&mut fence, extra, 30.0);
    demand(&mut fence, false, true);
    assert_eq!(fence.next_wake(0.0), f64::INFINITY);
    demand(&mut fence, true, false);
    assert_eq!(fence.schedule.notice, 0);
    assert_eq!(fence.schedule.budget, 5);
    assert_eq!(fence.schedule.lanes[DELTA].cursor, 30.0);
}

#[test]
fn browse_keeps_its_accepted_key_and_only_current_exhaustion_stops_it() {
    let mut fence = DmFence::new(false);
    for lane in [DELTA, COVERAGE] {
        let id = wake(&mut fence, 0.0, lane);
        accept(&mut fence, id, 0.0);
    }
    fence.step(Input::Browse);
    let first = wake(&mut fence, 0.0, BROWSE);
    accept(&mut fence, first, 11.0);
    assert_eq!(fence.next_wake(0.0), f64::INFINITY);
    fence.step(Input::Browse);
    let old = wake(&mut fence, 0.0, BROWSE);
    demand(&mut fence, true, false);
    let finish = |id| Input::Page {
        id,
        entries: &[],
        cursor: 0.0,
        done: true,
    };
    assert_eq!(fence.step(finish(old)).decision, Decision::Stale);
    assert_eq!(fence.schedule.lanes[BROWSE].cursor, 11.0);
    assert_eq!(fence.schedule.flags() & (DONE << BROWSE), 0);
    for lane in [DELTA, COVERAGE] {
        let id = wake(&mut fence, 0.0, lane);
        accept(&mut fence, id, 0.0);
    }
    let current = wake(&mut fence, 0.0, BROWSE);
    assert_eq!(fence.step(finish(current)).decision, Decision::Apply);
    assert_ne!(fence.schedule.flags() & (DONE << BROWSE), 0);
    fence.step(Input::Browse);
    assert_eq!(fence.next_wake(0.0), f64::INFINITY);
}

#[test]
fn changing_recovery_peer_fences_the_old_key_and_only_current_exhaustion_marks_absence() {
    let mut fence = DmFence::new(false);
    for lane in [DELTA, COVERAGE] {
        let id = wake(&mut fence, 0.0, lane);
        accept(&mut fence, id, 0.0);
    }
    fence.step(Input::Recover(7, false));
    let first = wake(&mut fence, 0.0, RECOVERY);
    accept(&mut fence, first, 11.0);
    let old = wake(&mut fence, 0.0, RECOVERY);
    fence.step(Input::Recover(8, false));
    let finish = |id| Input::Page {
        id,
        entries: &[],
        cursor: 0.0,
        done: true,
    };
    assert_eq!(fence.step(finish(old)).decision, Decision::Stale);
    assert_eq!(fence.schedule.lanes[RECOVERY].cursor, 0.0);
    assert!(!fence.schedule.absent);
    let current = wake(&mut fence, 0.0, RECOVERY);
    assert_eq!(fence.step(finish(current)).decision, Decision::Apply);
    assert!(fence.schedule.absent);
    assert_eq!(fence.next_wake(0.0), f64::INFINITY);
    fence.step(Input::Recover(8, false));
    assert!(!fence.schedule.absent);
    assert_ne!(fence.schedule.flags() & (PENDING << RECOVERY), 0);
}

#[test]
fn only_current_confirmed_renewal_with_an_active_peer_clears_a_lapsed_block() {
    for (renewed, active) in [(false, true), (true, false), (true, true)] {
        let mut fence = DmFence::new(false);
        open(&mut fence, 1);
        fence.step(Input::PeerRefusal(1, Block::AccessLapsed));
        for lane in [DELTA, COVERAGE] {
            let id = wake(&mut fence, 0.0, lane);
            accept(&mut fence, id, 0.0);
        }
        let id = wake(&mut fence, 0.0, HELD);
        fence.step(Input::Page {
            id,
            entries: &[row(1)],
            cursor: 0.0,
            done: true,
        });
        fence.step(Input::Recover(7, renewed));
        let entry = Entry {
            peer: 7,
            active,
            ..row(1)
        };
        let finish = |id| Input::Page {
            id,
            entries: std::slice::from_ref(&entry),
            cursor: 21.0,
            done: false,
        };
        let old = wake(&mut fence, 0.0, RECOVERY);
        demand(&mut fence, true, false);
        let stale = fence.step(finish(old));
        assert_eq!(stale.decision, Decision::Stale);
        assert!(stale.changes.is_empty());
        for lane in [DELTA, COVERAGE] {
            let id = wake(&mut fence, 0.0, lane);
            accept(&mut fence, id, 0.0);
        }
        let current = wake(&mut fence, 0.0, RECOVERY);
        let effects = fence.step(finish(current));
        assert!(effects.changes.contains(&Effect::Recovered(1)));
        assert_eq!(
            effects.changes.contains(&Effect::Block(1, None)),
            renewed && active
        );
        assert_eq!(fence.schedule.recovered, 1);
        assert!(!fence.schedule.absent);
        assert_eq!(fence.schedule.flags() & (PENDING << RECOVERY), 0);
    }
}

#[test]
fn refusal_reopens_on_demand_and_keeps_capacity_error_and_retry_deadline() {
    let mut fence = DmFence::new(false);
    let delta = wake(&mut fence, 0.0, DELTA);
    fence.step(Input::Failed {
        kind: RequestKind::List,
        id: delta,
        terminal: false,
        retry: Some(Retry {
            now: 0.0,
            after: 20_000.0,
            draw: 0.5,
            refused: true,
        }),
    });
    let coverage = wake(&mut fence, 0.0, COVERAGE);
    accept(&mut fence, coverage, 42.0);
    assert_eq!(fence.schedule.status, 2);
    assert_eq!(fence.next_wake(0.0), f64::INFINITY);
    assert_ne!(fence.schedule.flags() & STOPPED, 0);
    demand(&mut fence, false, true);
    assert_eq!(fence.schedule.flags() & STOPPED, 0);
    assert_ne!(fence.schedule.flags() & ERROR, 0);
    assert_eq!(fence.schedule.lanes[DELTA].attempt, 1);
    assert_eq!(fence.schedule.budget, 3);
    assert_eq!(fence.next_wake(0.0), 20_000.0);
    let retry = wake(&mut fence, 20_000.0, DELTA);
    accept(&mut fence, retry, 10.0);
    assert_eq!(fence.schedule.status, 1);
    assert_eq!(fence.schedule.lanes[DELTA].attempt, 0);
    assert_eq!(fence.schedule.lanes[DELTA].retry_at, 0.0);
    assert_eq!(fence.schedule.lanes[COVERAGE].cursor, 42.0);
}

#[test]
fn rejected_counts_rearm_held_reconciliation_without_replacing_the_baseline() {
    let mut fence = DmFence::new(false);
    let baseline = Baseline {
        as_of: 10.0,
        read: 2.0,
        unread: 8.0,
        main: 8.0,
        mention: 2.0,
    };
    let opening = fence.step(Input::StartOpen).ticket;
    fence.step(Input::Opened {
        id: opening,
        entry: Entry {
            baseline: Some(baseline),
            ..row(1)
        },
        renewed: false,
    });
    for lane in [DELTA, COVERAGE] {
        let id = wake(&mut fence, 0.0, lane);
        accept(&mut fence, id, 0.0);
    }
    let id = wake(&mut fence, 0.0, HELD);
    assert!(!fence.schedule.needs_round);
    let page = |id, baseline| Input::Page {
        id,
        entries: baseline,
        cursor: 0.0,
        done: true,
    };
    let entry = |unread| Entry {
        baseline: Some(Baseline { unread, ..baseline }),
        ..row(1)
    };
    let contradictory = [entry(9.0)];
    let rejected = fence.step(page(id, &contradictory));
    assert!(matches!(
        rejected.changes.as_slice(),
        [Effect::Row {
            baseline: BaselineChange::Rejected,
            ..
        }]
    ));
    assert_eq!(fence.schedule.status, 2);
    assert!(fence.schedule.needs_round);
    let retry = wake(&mut fence, 0.0, HELD);
    let accepted = fence.step(page(retry, &[entry(8.0)]));
    assert!(matches!(
        accepted.changes.as_slice(),
        [Effect::Row {
            baseline: BaselineChange::Merge,
            ..
        }]
    ));
    assert_eq!(fence.schedule.status, 1);
    assert!(!fence.schedule.needs_round);
}

#[test]
fn o5_rotates_shared_priority_and_reserves_both_discovery_slots() {
    let mut fence = DmFence::new(false);
    open(&mut fence, 1);
    fence.step(Input::Recover(7, false));
    for first_shared in [HELD, BROWSE, RECOVERY, HELD] {
        fence.step(Input::Browse);
        for lane in [DELTA, COVERAGE, first_shared] {
            let id = wake(&mut fence, 0.0, lane);
            fence.step(Input::Page {
                id,
                entries: &[row(1)],
                cursor: 1.0,
                done: false,
            });
        }
        demand(&mut fence, true, false);
    }
}

#[test]
fn pause_keeps_keys_and_history_reset_clears_discovery_state() {
    let mut fence = DmFence::new(false);
    open(&mut fence, 1);
    let id = wake(&mut fence, 0.0, DELTA);
    accept(&mut fence, id, 10.0);
    let id = wake(&mut fence, 0.0, COVERAGE);
    demand(&mut fence, false, true);
    fence.step(Input::Pause);
    assert_eq!(fence.next_wake(0.0), f64::INFINITY);
    assert!(!fence.schedule.queued);
    assert_eq!(accept(&mut fence, id, 20.0), Decision::Ignore);
    fence.step(Input::Resume);
    assert_eq!(fence.schedule.lanes[DELTA].cursor, 10.0);
    assert_eq!(fence.schedule.lanes[COVERAGE].cursor, 0.0);
    assert_eq!(fence.schedule.notice, 1);
    let id = wake(&mut fence, 0.0, DELTA);
    fence.step(Input::Reset);
    assert_eq!(accept(&mut fence, id, 30.0), Decision::Ignore);
    assert!(fence.schedule.lanes.iter().all(|lane| lane.cursor == 0.0));
    assert!(fence.schedule.round().is_empty());
    assert_eq!(fence.schedule.notice, 0);
    assert_eq!(fence.schedule.budget, 5);
    fence.step(Input::Resume);
    wake(&mut fence, 0.0, DELTA);
    fence.step(Input::Close);
    assert_eq!(fence.next_wake(0.0), f64::INFINITY);
    assert_eq!(fence.step(Input::Wake(0.0)).decision, Decision::Ignore);
}
