use super::*;
use rand::{RngExt, SeedableRng, rngs::StdRng};
use std::{collections::HashSet, sync::Barrier};
use tokio::time::advance;

fn scope(organization: u128, member: u128) -> Scope {
    Scope {
        organization: Uuid::from_u128(organization),
        member: Uuid::from_u128(member),
    }
}

fn immediate(gate: &ChannelListAdmission, scope: Scope) -> Ticket {
    let Entry::Ready(ticket) = gate.begin(scope).ok().unwrap() else {
        panic!("expected immediate admission");
    };
    ticket
}

fn queued(gate: &ChannelListAdmission, scope: Scope) -> Entry {
    let entry = gate.begin(scope).ok().unwrap();
    assert!(matches!(entry, Entry::Waiting { .. }));
    entry
}

fn granted(gate: &ChannelListAdmission, entry: &Entry) -> bool {
    let Entry::Waiting { guard, .. } = entry else {
        panic!("expected waiter");
    };
    matches!(
        lock_ignoring_poison(&gate.state)
            .waiters
            .get(&guard.id.unwrap()),
        Some(Waiter::Granted)
    )
}

fn check_invariants(gate: &ChannelListAdmission, tickets: usize) {
    let state = lock_ignoring_poison(&gate.state);
    let ids = state.queue.checked_ids();
    let queued: HashSet<_> = state
        .waiters
        .iter()
        .filter_map(|(id, waiter)| matches!(waiter, Waiter::Queued { .. }).then_some(*id))
        .collect();
    assert_eq!(ids.len(), queued.len());
    assert_eq!(ids.into_iter().collect::<HashSet<_>>(), queued);
    let grants = state.waiters.len() - queued.len();
    let free = gate.limit - state.running;
    assert_eq!(tickets + grants + free, gate.limit);
    if !queued.is_empty() {
        assert_eq!(free, 0);
    }
}

fn assert_empty(gate: &ChannelListAdmission) {
    check_invariants(gate, 0);
    assert_eq!(gate.test_occupancy(), (0, 0));
}

#[tokio::test(start_paused = true)]
async fn running_and_waiter_caps_are_exact_and_refusal_does_not_mutate_state() {
    let gate = ChannelListAdmission::default();
    let hot = scope(1, 1);
    let tickets: Vec<_> = (0..RUNNING_LIMIT).map(|_| immediate(&gate, hot)).collect();
    let mut waiting = Vec::new();

    for _ in 0..MEMBER_WAITER_LIMIT {
        waiting.push(queued(&gate, hot));
    }
    assert_eq!(gate.begin(hot).err(), Some(Refusal::MemberQueue));
    assert_eq!(gate.test_occupancy(), (RUNNING_LIMIT, MEMBER_WAITER_LIMIT));

    for index in MEMBER_WAITER_LIMIT..ORGANIZATION_WAITER_LIMIT {
        waiting.push(queued(&gate, scope(1, index as u128 + 1)));
    }
    assert_eq!(
        gate.begin(scope(1, 1000)).err(),
        Some(Refusal::OrganizationQueue)
    );
    assert_eq!(
        gate.test_occupancy(),
        (RUNNING_LIMIT, ORGANIZATION_WAITER_LIMIT)
    );

    for index in ORGANIZATION_WAITER_LIMIT..GLOBAL_WAITER_LIMIT {
        // Member identity is scoped by Organization.
        waiting.push(queued(
            &gate,
            scope(2, (index / MEMBER_WAITER_LIMIT) as u128 - 7),
        ));
    }
    assert_eq!(gate.begin(scope(3, 1)).err(), Some(Refusal::GlobalQueue));
    assert_eq!(gate.test_occupancy(), (RUNNING_LIMIT, GLOBAL_WAITER_LIMIT));
    check_invariants(&gate, tickets.len());

    drop(waiting);
    drop(tickets);
    assert_empty(&gate);
}

#[tokio::test(start_paused = true)]
async fn waiters_rotate_organizations_then_members_with_fifo_inside_each_member() {
    let gate = ChannelListAdmission::test_with_limit(1);
    let hot = scope(1, 1);
    let holder = immediate(&gate, hot);
    let mut hot_queue: Vec<_> = (0..MEMBER_WAITER_LIMIT)
        .map(|_| queued(&gate, hot))
        .collect();
    assert_eq!(gate.begin(hot).err(), Some(Refusal::MemberQueue));
    let second_member = queued(&gate, scope(1, 2));
    let foreign_first = queued(&gate, scope(2, 1));
    let foreign_second = queued(&gate, scope(2, 1));

    drop(holder);
    assert!(granted(&gate, &hot_queue[0]));
    assert!(!granted(&gate, &hot_queue[1]));
    assert!(!granted(&gate, &second_member));
    let hot_first = hot_queue.remove(0);
    drop(hot_first.wait().await.ok().unwrap());
    assert!(granted(&gate, &foreign_first));
    assert!(!granted(&gate, &foreign_second));
    drop(foreign_first.wait().await.ok().unwrap());
    assert!(granted(&gate, &second_member));
    assert!(!granted(&gate, &hot_queue[0]));
    drop(second_member.wait().await.ok().unwrap());
    assert!(granted(&gate, &foreign_second));
    drop(foreign_second.wait().await.ok().unwrap());

    for waiter in hot_queue {
        assert!(granted(&gate, &waiter));
        drop(waiter.wait().await.ok().unwrap());
    }
    assert_empty(&gate);
}

#[tokio::test(start_paused = true)]
async fn granted_waiter_dropped_before_poll_passes_the_slot_on() {
    let gate = ChannelListAdmission::test_with_limit(1);
    let hot = scope(1, 1);
    let holder = immediate(&gate, hot);
    let first = queued(&gate, hot);
    let second = queued(&gate, hot);
    drop(holder);
    assert!(granted(&gate, &first));
    drop(first);
    assert!(granted(&gate, &second));
    drop(second);
    assert_empty(&gate);
}

#[tokio::test(start_paused = true)]
async fn closed_receiver_before_grant_still_releases_slot_on_guard_drop() {
    let gate = ChannelListAdmission::test_with_limit(1);
    let hot = scope(1, 1);
    let holder = immediate(&gate, hot);
    let Entry::Waiting { guard, signal, .. } = queued(&gate, hot) else {
        unreachable!();
    };
    let second = queued(&gate, hot);
    drop(signal);
    drop(holder);
    assert_eq!(gate.test_occupancy(), (1, 1));
    drop(guard);
    assert!(granted(&gate, &second));
    drop(second.wait().await.ok().unwrap());
    assert_empty(&gate);
}

#[tokio::test(start_paused = true)]
async fn grant_racing_expiry_serves_or_releases() {
    let gate = ChannelListAdmission::test_with_limit(1);
    let hot = scope(1, 1);
    let holder = immediate(&gate, hot);
    let mut first = std::pin::pin!(queued(&gate, hot).wait());
    let next = queued(&gate, hot);
    let waker = std::task::Waker::noop();
    assert!(
        first
            .as_mut()
            .poll(&mut std::task::Context::from_waker(waker))
            .is_pending()
    );
    advance(WAIT_LIMIT).await;
    drop(holder);
    let ticket = first.await.ok().unwrap();
    assert_eq!(next.wait().await.err(), Some(Refusal::Expired));
    assert_eq!(gate.test_occupancy(), (1, 0));
    drop(ticket);
    assert_empty(&gate);
}

#[tokio::test(start_paused = true)]
async fn queued_cancellation_races_release_without_leaking_slots() {
    let gate = ChannelListAdmission::test_with_limit(1);
    let hot = scope(1, 1);
    for _ in 0..10 {
        let holder = immediate(&gate, hot);
        let cancelled = queued(&gate, hot);
        let survivor = queued(&gate, hot);
        let barrier = Barrier::new(2);
        std::thread::scope(|threads| {
            threads.spawn(|| {
                barrier.wait();
                drop(cancelled);
            });
            barrier.wait();
            drop(holder);
        });
        assert!(granted(&gate, &survivor));
        drop(survivor.wait().await.ok().unwrap());
        assert_empty(&gate);
    }
}

#[tokio::test(start_paused = true)]
async fn panic_while_holding_ticket_releases_to_next_waiter() {
    let gate = ChannelListAdmission::test_with_limit(1);
    let hot = scope(1, 1);
    let ticket = immediate(&gate, hot);
    let next = queued(&gate, hot);
    let result = std::panic::catch_unwind(move || {
        let _ticket = ticket;
        panic!("Channel-list holder panicked");
    });
    assert!(result.is_err());
    assert!(granted(&gate, &next));
    drop(next.wait().await.ok().unwrap());
    assert_empty(&gate);
}

#[tokio::test(start_paused = true)]
async fn seeded_interleavings_never_leak_slots() {
    let gate = ChannelListAdmission::default();
    let mut rng = StdRng::seed_from_u64(1321);
    let mut tickets = Vec::new();
    let mut waiters = Vec::new();

    for _ in 0..10_000 {
        match rng.random_range(0..10) {
            0..=4 => {
                let scope = scope(rng.random_range(1..=3), rng.random_range(1..=4));
                match gate.begin(scope) {
                    Ok(Entry::Ready(ticket)) => tickets.push(ticket),
                    Ok(waiter) => waiters.push(waiter),
                    Err(_) => {}
                }
            }
            5 => drop(tickets.pop()),
            6 if !waiters.is_empty() => {
                let index = rng.random_range(0..waiters.len());
                drop(waiters.swap_remove(index));
            }
            7..=8 => {
                if let Some(index) = waiters.iter().position(|entry| granted(&gate, entry)) {
                    let waiter = waiters.swap_remove(index);
                    if rng.random() {
                        drop(waiter);
                    } else {
                        tickets.push(waiter.wait().await.ok().unwrap());
                    }
                }
            }
            9 => {
                advance(WAIT_LIMIT).await;
                for waiter in waiters.drain(..) {
                    if let Ok(ticket) = waiter.wait().await {
                        tickets.push(ticket);
                    }
                }
            }
            _ => {}
        }
        check_invariants(&gate, tickets.len());
    }
    drop(waiters);
    drop(tickets);
    assert_empty(&gate);
}
