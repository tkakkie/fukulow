use super::*;

fn start(fence: &mut DmFence, kind: RequestKind) -> Token {
    let effects = fence.step(Input::Start(kind));
    assert_eq!(effects.decision, Decision::Apply);
    effects.tokens[0]
}

fn page(fence: &mut DmFence, id: Token, rows: &[Token], omitted: &[Token]) -> Effects {
    fence.step(Input::Page { id, rows, omitted })
}

fn fail(fence: &mut DmFence, kind: RequestKind, id: Token, terminal: bool) -> Decision {
    fence.step(Input::Failed { kind, id, terminal }).decision
}

#[test]
fn a_boundary_rejects_old_pages_and_open_snapshots() {
    let mut fence = DmFence::new(false);
    let old_list = start(&mut fence, RequestKind::List);
    let old_open = start(&mut fence, RequestKind::Open);
    fence.step(Input::Boundary(0));

    let stale = page(&mut fence, old_list, &[0.0], &[1.0]);
    assert_eq!(stale.decision, Decision::Stale);
    assert!(stale.tokens.is_empty());
    assert_eq!(
        fence
            .step(Input::Opened {
                id: old_open,
                access: 0.0
            })
            .decision,
        Decision::Stale
    );

    let current = start(&mut fence, RequestKind::List);
    assert_eq!(
        page(&mut fence, old_list, &[0.0], &[]).decision,
        Decision::Ignore
    );
    assert_eq!(
        page(&mut fence, current, &[0.0], &[]).decision,
        Decision::Apply
    );
}

#[test]
fn grant_lifetimes_fence_updates_and_held_omissions() {
    let mut fence = DmFence::new(false);
    let old = fence.step(Input::Boundary(1)).tokens[0];
    let request = start(&mut fence, RequestKind::List);
    let open = start(&mut fence, RequestKind::Open);
    let new = fence
        .step(Input::Opened {
            id: open,
            access: 0.0,
        })
        .tokens[0];
    let effects = page(&mut fence, request, &[old, new, 0.0], &[0.0, old, new]);
    assert_eq!(effects.decision, Decision::Apply);
    assert_eq!(&effects.tokens[..2], &[old, 0.0]);
    assert!(effects.tokens[2] > new);
    assert_eq!(&effects.tokens[3..], &[0.0, 1.0, 0.0]);

    let request = start(&mut fence, RequestKind::List);
    let drop = fence.step(Input::Access {
        retained: true,
        revoked: true,
    });
    assert_eq!(drop.decision, Decision::Drop);
    assert_eq!(
        page(&mut fence, request, &[old], &[]).decision,
        Decision::Stale
    );

    let replacement = fence.step(Input::Access {
        retained: true,
        revoked: false,
    });
    assert_eq!(replacement.decision, Decision::Apply);
    assert!(replacement.tokens[0] > old);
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
        fence.step(Input::Boundary(0));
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
        fence
            .step(Input::Opened {
                id: open,
                access: 0.0
            })
            .decision,
        Decision::Stale
    );
    assert_eq!(
        fence.step(Input::Start(RequestKind::List)).decision,
        Decision::Ignore
    );
    fence.step(Input::Resume);
    let reread = start(&mut fence, RequestKind::Open);
    assert_eq!(
        fail(&mut fence, RequestKind::Open, open, true),
        Decision::Ignore
    );
    assert_eq!(
        fence
            .step(Input::Opened {
                id: reread,
                access: 0.0
            })
            .decision,
        Decision::Apply
    );
}
