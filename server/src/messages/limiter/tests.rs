use super::*;

fn key() -> Key {
    (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4())
}

fn lead(limiter: &SendLimiter, key: Key) -> Lead {
    match limiter.begin(key, 0).unwrap() {
        Begin::Leader(lead) => lead,
        Begin::Wait(..) => panic!("expected leader"),
    }
}

fn limiter() -> SendLimiter {
    let limiter = SendLimiter::default();
    limiter.enforce();
    limiter
}

fn send(limiter: &SendLimiter, sender: Sender) -> Result<(), Refusal> {
    let mut lead = lead(limiter, (sender.0, sender.1, Uuid::new_v4()));
    let result = lead.charge();
    lead.settle(false, None);
    result
}

#[test]
fn exhaustion_and_refill_follow_the_fake_clock() {
    let limiter = limiter();
    let sender = (Uuid::new_v4(), Uuid::new_v4());
    for _ in 0..BURST {
        send(&limiter, sender).unwrap();
    }
    assert_eq!(send(&limiter, sender), Err(Refusal::Throttled(1)));
    limiter.advance(Duration::from_millis(999));
    assert_eq!(send(&limiter, sender), Err(Refusal::Throttled(1)));
    limiter.advance(Duration::from_millis(1));
    send(&limiter, sender).unwrap();
    assert_eq!(send(&limiter, sender), Err(Refusal::Throttled(1)));
    // Refill is capped at the burst.
    limiter.advance(Duration::from_secs(60));
    for _ in 0..BURST {
        send(&limiter, sender).unwrap();
    }
    assert!(send(&limiter, sender).is_err());
}

#[test]
fn budgets_are_per_member_and_per_organization() {
    let limiter = limiter();
    let (organization, member) = (Uuid::new_v4(), Uuid::new_v4());
    for _ in 0..BURST {
        send(&limiter, (organization, member)).unwrap();
    }
    assert!(send(&limiter, (organization, member)).is_err());
    send(&limiter, (organization, Uuid::new_v4())).unwrap();
    send(&limiter, (Uuid::new_v4(), member)).unwrap();
}

#[test]
fn identical_in_flight_requests_wait_and_the_waiter_cap_refuses() {
    let limiter = limiter();
    let key = key();
    let leader = lead(&limiter, key);
    let mut waiters = Vec::new();
    for _ in 0..MAX_WAITERS {
        match limiter.begin(key, 0).unwrap() {
            Begin::Wait(receiver, _) => waiters.push(receiver),
            Begin::Leader(_) => panic!("expected waiter"),
        }
    }
    assert!(matches!(limiter.begin(key, 0), Err(Refusal::Saturated)));
    drop(waiters.pop());
    assert!(matches!(limiter.begin(key, 0), Ok(Begin::Wait(..))));
    leader.settle(false, Some(super::super::MessageError::ReplyParentNotFound));
    // Waiters see the leader's execution and its failure; they never begin again.
    assert!(waiters.iter_mut().all(|w| w.has_changed().is_err()));
    assert!(waiters.iter().all(|w| matches!(
        &*w.borrow(),
        Settled::Executed(Some(failure))
            if matches!(**failure, super::super::MessageError::ReplyParentNotFound)
    )));
    assert_eq!(limiter.pending(), 0);
}

fn exhaust(limiter: &SendLimiter, sender: Sender) {
    while send(limiter, sender).is_ok() {}
}

#[test]
fn unknown_commit_gives_one_free_retry_until_the_deadline() {
    let limiter = limiter();
    let key = key();
    let sender = (key.0, key.1);
    let mut first = lead(&limiter, key);
    first.charge().unwrap();
    first.executing();
    drop(first);
    exhaust(&limiter, sender);
    // Empty bucket, but the retry of an unknown COMMIT is free.
    let mut retry = lead(&limiter, key);
    retry.charge().unwrap();
    // A confirmed failure clears the marker: the next attempt pays.
    retry.settle(false, None);
    assert_eq!(lead(&limiter, key).charge(), Err(Refusal::Throttled(1)));
    // The marker expires with its deadline.
    limiter.advance(Duration::from_secs(BURST));
    let mut paid = lead(&limiter, key);
    paid.charge().unwrap();
    paid.settle(true, None);
    limiter.advance(UNKNOWN_TTL);
    exhaust(&limiter, sender);
    assert_eq!(lead(&limiter, key).charge(), Err(Refusal::Throttled(1)));
}

#[test]
fn another_intent_waits_without_sharing_and_pays_without_taking_the_free_retry() {
    let limiter = limiter();
    let key = key();
    let mut paid = lead(&limiter, key);
    assert!(matches!(limiter.begin(key, 0), Ok(Begin::Wait(_, true))));
    assert!(matches!(limiter.begin(key, 1), Ok(Begin::Wait(_, false))));
    paid.charge().unwrap();
    paid.settle(true, None);
    exhaust(&limiter, (key.0, key.1));
    // Another intent pays even with the marker present, and leaves it in place.
    let Ok(Begin::Leader(mut other)) = limiter.begin(key, 1) else {
        panic!("expected leader");
    };
    assert_eq!(other.charge(), Err(Refusal::Throttled(1)));
    drop(other);
    limiter.advance(Duration::from_secs(1));
    let Ok(Begin::Leader(mut other)) = limiter.begin(key, 1) else {
        panic!("expected leader");
    };
    other.charge().unwrap();
    other.executing();
    other.settle(false, None);
    // The original intent still has its free retry.
    lead(&limiter, key).charge().unwrap();
}

#[test]
fn a_free_retry_that_is_unknown_again_earns_no_further_free_retry() {
    let limiter = limiter();
    let key = key();
    let mut paid = lead(&limiter, key);
    paid.charge().unwrap();
    paid.settle(true, None);
    exhaust(&limiter, (key.0, key.1));
    let mut free = lead(&limiter, key);
    free.charge().unwrap();
    free.executing();
    free.settle(true, None);
    assert_eq!(limiter.pending(), 0);
    assert_eq!(lead(&limiter, key).charge(), Err(Refusal::Throttled(1)));
}

#[test]
fn a_free_retry_dropped_before_execution_keeps_the_marker() {
    let limiter = limiter();
    let key = key();
    let mut paid = lead(&limiter, key);
    paid.charge().unwrap();
    paid.settle(true, None);
    exhaust(&limiter, (key.0, key.1));
    // Cancelled or refused by admission before persistence: still free next time.
    let mut cancelled = lead(&limiter, key);
    cancelled.charge().unwrap();
    drop(cancelled);
    assert_eq!(limiter.pending(), 1);
    let mut retry = lead(&limiter, key);
    retry.charge().unwrap();
    // An expired marker is not restored.
    limiter.advance(UNKNOWN_TTL);
    drop(retry);
    assert_eq!(limiter.pending(), 0);
}

#[test]
fn dropping_before_execution_releases_the_key_and_wakes_waiters_to_begin_again() {
    let limiter = limiter();
    let key = key();
    let lead = lead(&limiter, key);
    let Ok(Begin::Wait(mut waiter, _)) = limiter.begin(key, 0) else {
        panic!("expected waiter");
    };
    // Throttled or cancelled before paying: nothing was charged.
    drop(lead);
    assert_eq!(limiter.pending(), 0);
    assert!(matches!(&*waiter.borrow_and_update(), Settled::Released));
}

#[test]
fn a_charged_lead_that_never_executes_settles_waiters_without_a_second_charge() {
    let limiter = limiter();
    let key = key();
    let sender = (key.0, key.1);
    for refuse in [true, false] {
        let mut lead = lead(&limiter, key);
        let Ok(Begin::Wait(mut waiter, true)) = limiter.begin(key, 0) else {
            panic!("expected identical waiter");
        };
        lead.charge().unwrap();
        if refuse {
            lead.refuse(super::super::MessageError::AdmissionRejected);
        } else {
            drop(lead);
        }
        assert_eq!(limiter.pending(), 0);
        assert!(matches!(&*waiter.borrow_and_update(), Settled::Refused(_)));
    }
    // Two charges in total, one per lead: BURST - 2 tokens remain.
    for _ in 2..BURST {
        send(&limiter, sender).unwrap();
    }
    assert!(send(&limiter, sender).is_err());
}

#[test]
fn configured_limits_change_only_size_and_refill() {
    assert_eq!(SendLimit::configured(None, None), Ok(SendLimit::default()));
    for bad in ["0", "-1", "1.5", "", " 5", "abc", "1000001"] {
        assert!(SendLimit::configured(Some(bad), None).is_err(), "{bad:?}");
        assert!(SendLimit::configured(None, Some(bad)).is_err(), "{bad:?}");
    }
    let limit = SendLimit::configured(Some("3"), Some("2")).unwrap();
    let limiter = SendLimiter::new(limit);
    limiter.enforce();
    let sender = (Uuid::new_v4(), Uuid::new_v4());
    for _ in 0..3 {
        send(&limiter, sender).unwrap();
    }
    assert_eq!(send(&limiter, sender), Err(Refusal::Throttled(1)));
    // Two tokens per second: one token after 500 ms.
    limiter.advance(Duration::from_millis(499));
    assert!(send(&limiter, sender).is_err());
    limiter.advance(Duration::from_millis(1));
    send(&limiter, sender).unwrap();
    // Caps and duplicate tracking are unchanged.
    let key = key();
    let _leader = lead(&limiter, key);
    let waiters: Vec<_> = (0..MAX_WAITERS).map(|_| limiter.begin(key, 0)).collect();
    assert!(waiters.iter().all(|w| matches!(w, Ok(Begin::Wait(..)))));
    assert!(matches!(limiter.begin(key, 0), Err(Refusal::Saturated)));
    let max = SendLimit::configured(Some("1000000"), Some("1000000")).unwrap();
    let limiter = SendLimiter::new(max);
    limiter.enforce();
    send(&limiter, sender).unwrap();
    limiter.advance(Duration::from_secs(u64::from(u32::MAX)));
    send(&limiter, sender).unwrap();
}

#[test]
fn pending_cap_refuses_new_keys_without_dropping_entries() {
    let limiter = limiter();
    let leads: Vec<_> = (0..MAX_PENDING).map(|_| lead(&limiter, key())).collect();
    assert!(matches!(limiter.begin(key(), 0), Err(Refusal::Saturated)));
    assert_eq!(limiter.pending(), MAX_PENDING);
    drop(leads);
    assert!(matches!(limiter.begin(key(), 0), Ok(Begin::Leader(_))));
}

#[test]
fn expired_unknown_markers_are_reclaimed_at_the_pending_cap() {
    let limiter = SendLimiter::new(SendLimit::configured(Some("1000000"), None).unwrap());
    limiter.enforce();
    for _ in 0..MAX_PENDING {
        let mut lead = lead(&limiter, key());
        lead.charge().unwrap();
        lead.executing();
    }
    assert!(matches!(limiter.begin(key(), 0), Err(Refusal::Saturated)));
    limiter.advance(UNKNOWN_TTL);
    assert!(matches!(limiter.begin(key(), 0), Ok(Begin::Leader(_))));
}

#[test]
fn bucket_cap_reclaims_only_full_buckets_and_otherwise_fails_closed() {
    let limiter = limiter();
    let organization = Uuid::new_v4();
    let members: Vec<_> = (0..MAX_BUCKETS).map(|_| Uuid::new_v4()).collect();
    for member in &members {
        send(&limiter, (organization, *member)).unwrap();
    }
    assert_eq!(
        send(&limiter, (organization, Uuid::new_v4())),
        Err(Refusal::Saturated)
    );
    assert_eq!(limiter.buckets(), MAX_BUCKETS);
    // A partly used bucket keeps its debt.
    for _ in 1..BURST {
        send(&limiter, (organization, members[0])).unwrap();
    }
    assert!(send(&limiter, (organization, members[0])).is_err());
    limiter.advance(Duration::from_secs(1));
    // Every other bucket is full again and reclaimable; members[0] is not.
    send(&limiter, (organization, Uuid::new_v4())).unwrap();
    assert_eq!(limiter.buckets(), 2);
    send(&limiter, (organization, members[0])).unwrap();
    assert!(send(&limiter, (organization, members[0])).is_err());
}
