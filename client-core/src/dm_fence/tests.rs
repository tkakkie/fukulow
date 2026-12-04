use super::*;

fn start(fence: &mut DmFence, kind: RequestKind) -> Token {
    // These fencing and row tests control list issuance independently of lane eligibility.
    let effects = match kind {
        RequestKind::List => fence.issue_request(kind),
        RequestKind::Open => fence.step(Input::StartOpen),
    };
    assert_eq!(effects.decision, Decision::Apply);
    effects.ticket
}

fn row(slot: Slot) -> Entry {
    Entry {
        slot,
        active: true,
        baseline: None,
        peer: 0,
    }
}

fn page(fence: &mut DmFence, id: Token, entries: &[Entry], held: &[Slot]) -> Effects {
    if !held.is_empty() {
        fence.schedule.lane = HELD;
        fence.schedule.batch = held.to_vec();
    }
    let effects = fence.step(Input::Page {
        id,
        entries,
        cursor: 0.0,
        done: false,
    });
    fence.schedule.lane = 0;
    effects
}

fn opened(fence: &mut DmFence, id: Token, entry: Entry, renewed: bool) -> Effects {
    fence.step(Input::Opened { id, entry, renewed })
}

fn access(fence: &mut DmFence, slot: Slot, revoked: bool) -> Effects {
    fence.step(Input::Access { slot, revoked })
}

fn fail(fence: &mut DmFence, kind: RequestKind, id: Token, terminal: bool) -> Decision {
    fence
        .step(Input::Failed {
            kind,
            id,
            terminal,
            retry: None,
        })
        .decision
}

#[test]
fn a_boundary_rejects_old_pages_and_open_snapshots() {
    let mut fence = DmFence::new(false);
    let old_list = start(&mut fence, RequestKind::List);
    let old_open = start(&mut fence, RequestKind::Open);
    fence.step(Input::Demand {
        replace: Some(&[]),
        periodic: false,
        notice: false,
    });

    let stale = page(&mut fence, old_list, &[row(1)], &[2]);
    assert_eq!(stale.decision, Decision::Stale);
    assert!(stale.changes.is_empty());
    assert_eq!(
        opened(&mut fence, old_open, row(1), false).decision,
        Decision::Stale
    );

    let current = start(&mut fence, RequestKind::List);
    assert_eq!(
        page(&mut fence, old_list, &[row(1)], &[]).decision,
        Decision::Ignore
    );
    assert_eq!(
        page(&mut fence, current, &[row(1)], &[]).decision,
        Decision::Apply
    );
}

#[test]
fn grant_lifetimes_fence_updates_and_held_omissions() {
    let mut fence = DmFence::new(false);
    let request = start(&mut fence, RequestKind::List);
    page(&mut fence, request, &[row(1), row(2)], &[]);
    let request = start(&mut fence, RequestKind::List);
    let open = start(&mut fence, RequestKind::Open);
    opened(&mut fence, open, row(3), false);
    let open = start(&mut fence, RequestKind::Open);
    opened(&mut fence, open, row(5), false);
    let effects = page(
        &mut fence,
        request,
        &[row(1), row(3), row(4), row(4)],
        &[2, 3, 5],
    );
    assert_eq!(effects.decision, Decision::Apply);
    assert!(matches!(
        &effects.changes[..],
        [
            Effect::Row {
                offset: 0,
                inserted: false,
                ..
            },
            Effect::Row { offset: 2, .. },
            Effect::Drop(2)
        ]
    ));

    let request = start(&mut fence, RequestKind::List);
    assert_eq!(access(&mut fence, 1, true).changes, [Effect::Drop(1)]);
    assert_eq!(
        page(&mut fence, request, &[row(1)], &[]).decision,
        Decision::Stale
    );
    assert!(access(&mut fence, 1, false).changes.is_empty());
    assert_eq!(
        access(&mut fence, 3, false).changes,
        [Effect::Invalidate(3)]
    );
}

#[test]
fn late_terminals_cannot_close_after_retirement() {
    for kind in [RequestKind::List, RequestKind::Open] {
        let mut fence = DmFence::new(false);
        let retired = start(&mut fence, kind);
        fence.step(Input::Reset);
        fence.step(Input::Resume);
        let current = start(&mut fence, kind);
        assert_eq!(fail(&mut fence, kind, retired, true), Decision::Ignore);
        assert_eq!(fail(&mut fence, kind, current, false), Decision::Apply);

        let current = start(&mut fence, kind);
        fence.step(Input::Demand {
            replace: Some(&[]),
            periodic: false,
            notice: false,
        });
        assert_eq!(fail(&mut fence, kind, current, true), Decision::Close);
        assert_eq!(fence.step(Input::Resume).decision, Decision::Ignore);
    }
}

#[test]
fn disconnect_retires_list_work_but_preserves_a_confirmed_open_for_reread() {
    let mut fence = DmFence::new(false);
    let list = start(&mut fence, RequestKind::List);
    let open = start(&mut fence, RequestKind::Open);
    fence.step(Input::Pause);
    assert_eq!(
        fail(&mut fence, RequestKind::List, list, true),
        Decision::Ignore
    );
    assert_eq!(
        opened(&mut fence, open, row(1), false).decision,
        Decision::Stale
    );
    assert_eq!(fence.step(Input::Wake(0.0)).decision, Decision::Ignore);
    fence.step(Input::Resume);
    let reread = start(&mut fence, RequestKind::Open);
    assert_eq!(
        fail(&mut fence, RequestKind::Open, open, true),
        Decision::Ignore
    );
    assert_eq!(
        opened(&mut fence, reread, row(1), false).decision,
        Decision::Apply
    );
}

#[test]
fn revoked_rows_stay_removed_and_cannot_retain_a_peer_refusal() {
    let mut fence = DmFence::new(false);
    let id = start(&mut fence, RequestKind::List);
    page(&mut fence, id, &[row(1)], &[]);
    let refusal = || Input::PeerRefusal(1, Block::AccessLapsed);
    assert_eq!(
        fence.step(refusal()).changes,
        [Effect::Block(1, Some(Block::AccessLapsed))]
    );

    let id = start(&mut fence, RequestKind::List);
    assert_eq!(access(&mut fence, 1, true).changes, [Effect::Drop(1)]);
    assert_eq!(
        page(&mut fence, id, &[row(1)], &[]).decision,
        Decision::Stale
    );
    assert!(fence.step(refusal()).changes.is_empty());

    let id = start(&mut fence, RequestKind::List);
    let fresh = page(&mut fence, id, &[row(1)], &[]);
    assert!(matches!(
        &fresh.changes[..],
        [Effect::Row { inserted: true, .. }]
    ));
}

#[test]
fn selected_row_survives_eviction_and_victims_lose_their_blocks() {
    let mut fence = DmFence::new(false);
    for offset in [1, 51, 101, 151] {
        let entries = (offset..offset + 50).map(row).collect::<Vec<_>>();
        let id = start(&mut fence, RequestKind::List);
        page(&mut fence, id, &entries, &[]);
    }
    // Recovery selects without changing recency. Protect the oldest row by selection alone.
    let id = start(&mut fence, RequestKind::List);
    fence.schedule.lane = RECOVERY;
    fence.schedule.peer = 1;
    page(&mut fence, id, &[Entry { peer: 1, ..row(1) }], &[]);
    fence.step(Input::PeerRefusal(2, Block::Deactivated));

    let id = start(&mut fence, RequestKind::List);
    let eviction = page(&mut fence, id, &[row(201)], &[]);
    assert!(matches!(
        &eviction.changes[..],
        [Effect::Row { .. }, Effect::Drop(2)]
    ));
    assert!(
        fence
            .step(Input::PeerRefusal(2, Block::Deactivated))
            .changes
            .is_empty()
    );
    assert_eq!(
        fence
            .step(Input::PeerRefusal(1, Block::AccessLapsed))
            .changes,
        [Effect::Block(1, Some(Block::AccessLapsed))]
    );

    let id = start(&mut fence, RequestKind::List);
    let restored = page(&mut fence, id, &[row(2)], &[]);
    assert!(matches!(
        &restored.changes[..],
        [Effect::Row { inserted: true, .. }, Effect::Drop(3)]
    ));
}

#[test]
fn stale_renewal_cannot_clear_a_block_or_apply_row_effects() {
    let mut fence = DmFence::new(false);
    let open = start(&mut fence, RequestKind::Open);
    opened(&mut fence, open, row(1), false);
    fence.step(Input::PeerRefusal(1, Block::AccessLapsed));

    let open = start(&mut fence, RequestKind::Open);
    fence.step(Input::Demand {
        replace: Some(&[]),
        periodic: false,
        notice: false,
    });
    let stale = opened(&mut fence, open, row(1), true);
    assert_eq!(stale.decision, Decision::Stale);
    assert!(stale.changes.is_empty());

    let open = start(&mut fence, RequestKind::Open);
    let current = opened(&mut fence, open, row(1), true);
    assert!(current.changes.contains(&Effect::Block(1, None)));
}

#[test]
fn p8_rejects_a_snapshot_if_any_equal_position_count_increases() {
    let mut fence = DmFence::new(false);
    let old = Baseline {
        as_of: 10.0,
        read: 2.0,
        unread: 8.0,
        main: 8.0,
        mention: 2.0,
    };
    let mut submit = |baseline| {
        let id = start(&mut fence, RequestKind::List);
        let effects = page(
            &mut fence,
            id,
            &[Entry {
                baseline: Some(baseline),
                ..row(1)
            }],
            &[],
        );
        match &effects.changes[..] {
            [Effect::Row { baseline, .. }] => *baseline,
            other => panic!("expected one row effect, got {other:?}"),
        }
    };
    use BaselineChange::*;
    assert_eq!(submit(old), Replace);
    assert_eq!(
        submit(Baseline {
            unread: 9.0,
            main: 7.0,
            mention: 1.0,
            ..old
        }),
        Rejected
    );
    assert_eq!(
        submit(Baseline {
            unread: 7.0,
            main: 9.0,
            mention: 1.0,
            ..old
        }),
        Rejected
    );
    assert_eq!(
        submit(Baseline {
            unread: 7.0,
            main: 7.0,
            mention: 3.0,
            ..old
        }),
        Rejected
    );
    assert_eq!(
        submit(Baseline {
            unread: 7.0,
            main: 7.0,
            mention: 1.0,
            ..old
        }),
        Merge
    );
    assert_eq!(submit(old), Rejected);
    assert_eq!(submit(Baseline { read: 3.0, ..old }), Merge);
    assert_eq!(submit(Baseline { as_of: 11.0, ..old }), Merge);
}
