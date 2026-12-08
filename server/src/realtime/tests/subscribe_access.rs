use super::{
    access_loss::{access_lost, grant, owner},
    *,
};
use crate::{
    auth::{SessionChanges, SubscriptionRecheck, SubscriptionScope},
    channels::{AccessChanges, AccessWatch, activity::Notice, tests::extract_auth},
};
use std::sync::atomic::Ordering;

#[derive(Clone, Copy, Debug)]
enum Snapshot {
    Before,
    After,
}

impl Snapshot {
    fn gate(self, access: &AccessChanges, channel: Uuid) -> Arc<Gate> {
        match self {
            Self::Before => access.subscribe_hooks.before_read.register(channel),
            Self::After => access.subscribe_hooks.after_read.register(channel),
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum Observation {
    Missed,
    Signal,
    Recheck,
}

struct Subscription {
    f: Fixture,
    reader: Uuid,
    token: String,
    channel: Uuid,
    message: Value,
}

impl Subscription {
    async fn new(pool: &PgPool, guest: bool) -> Self {
        let f = fixture(pool).await;
        let (reader, token) = member(pool, f.organization).await;
        let channel = if guest {
            set_role(pool, f.organization, reader, "guest").await;
            f.channel
        } else {
            channel(pool, f.organization, f.member, true).await
        };
        grant(pool, f.organization, channel, reader).await;
        let message = send(&f, &f.token, channel, Uuid::new_v4(), "protected replay").await;
        f.state
            .message_delivery
            .channel_access
            .activity
            .drained()
            .await;
        Self {
            f,
            reader,
            token,
            channel,
            message,
        }
    }

    fn access(&self) -> &AccessChanges {
        &self.f.state.message_delivery.channel_access
    }

    fn scope(&self) -> SubscriptionScope {
        SubscriptionScope::Channel(self.f.organization, self.channel)
    }

    async fn start(&self, snapshot: Snapshot) -> (Client, Arc<Gate>) {
        let gate = snapshot.gate(self.access(), self.channel);
        let mut socket = self.f.server.connect(&self.token).await;
        subscribe(&mut socket, self.channel, 0).await;
        gate.entered().await;
        (socket, gate)
    }

    async fn revoke(&self, pool: &PgPool, observation: Observation) {
        sqlx::query("DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3")
            .bind(self.f.organization).bind(self.channel).bind(self.reader)
            .execute(pool).await.unwrap();
        match observation {
            Observation::Missed => {}
            Observation::Signal => {
                self.access()
                    .observe_loss(self.f.organization, self.channel, (self.reader, 0))
            }
            Observation::Recheck => self.recheck().await,
        }
    }

    async fn recheck(&self) {
        self.access()
            .check(&self.f.state.pool, self.scope())
            .await
            .unwrap();
    }

    async fn regrant(&self, pool: &PgPool) {
        grant(pool, self.f.organization, self.channel, self.reader).await;
    }

    async fn promote(&self, pool: &PgPool) {
        set_role(pool, self.f.organization, self.reader, "member").await;
    }

    async fn deactivate(&self, pool: &PgPool) {
        sqlx::query("UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2")
            .bind(self.f.organization)
            .bind(self.reader)
            .execute(pool)
            .await
            .unwrap();
    }

    async fn assert_replayed(&self, socket: &mut Client) {
        assert_eq!(event(socket).await["message"], self.message);
        ready(socket, self.channel, 1).await;
    }

    async fn assert_no_more_delivery(&self, socket: &mut Client) {
        assert!(
            activity::collect(&self.access().activity, socket)
                .await
                .is_empty()
        );
    }
}

async fn set_role(pool: &PgPool, org: Uuid, reader: Uuid, role: &str) {
    sqlx::query("UPDATE users SET role=$3 WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(reader)
        .bind(role)
        .execute(pool)
        .await
        .unwrap();
}

#[fukulow_test::test]
async fn removed_channel_denies_before_snapshot_and_loses_after_snapshot(pool: PgPool) {
    for snapshot in [Snapshot::Before, Snapshot::After] {
        for observation in [Observation::Missed, Observation::Signal] {
            let case = Subscription::new(&pool, false).await;
            let (mut socket, gate) = case.start(snapshot).await;
            case.revoke(&pool, observation).await;
            gate.release();
            match snapshot {
                Snapshot::Before => denied(&mut socket, case.channel).await,
                Snapshot::After => access_lost(&mut socket, case.channel).await,
            }
            case.assert_no_more_delivery(&mut socket).await;
        }
    }
}

#[fukulow_test::test]
async fn private_regrant_uses_snapshot_lifetime_and_preserves_observed_loss(pool: PgPool) {
    for snapshot in [Snapshot::Before, Snapshot::After] {
        for observation in [
            Observation::Missed,
            Observation::Signal,
            Observation::Recheck,
        ] {
            let case = Subscription::new(&pool, false).await;
            let (mut socket, gate) = case.start(snapshot).await;
            case.revoke(&pool, observation).await;
            case.regrant(&pool).await;
            gate.release();
            if matches!(
                (snapshot, observation),
                (Snapshot::Before, Observation::Missed)
            ) {
                case.assert_replayed(&mut socket).await;
            } else {
                access_lost(&mut socket, case.channel).await;
            }
            case.assert_no_more_delivery(&mut socket).await;
        }
    }
}

#[fukulow_test::test]
async fn guest_promotion_uses_public_access_only_when_loss_was_unobserved(pool: PgPool) {
    for snapshot in [Snapshot::Before, Snapshot::After] {
        for observation in [
            Observation::Missed,
            Observation::Signal,
            Observation::Recheck,
        ] {
            let case = Subscription::new(&pool, true).await;
            let (mut socket, gate) = case.start(snapshot).await;
            case.revoke(&pool, observation).await;
            case.promote(&pool).await;
            gate.release();
            // A missed loss followed by promotion between two snapshots was
            // also invisible to the original post-registration read and catch-up.
            if matches!(observation, Observation::Missed) {
                case.assert_replayed(&mut socket).await;
            } else {
                access_lost(&mut socket, case.channel).await;
            }
            case.assert_no_more_delivery(&mut socket).await;
        }
    }
}

async fn changed_guest_grant(pool: &PgPool, recheck_promotion: bool) {
    let case = Subscription::new(pool, true).await;
    let (mut socket, gate) = case.start(Snapshot::After).await;
    case.revoke(pool, Observation::Missed).await;
    case.regrant(pool).await;
    case.recheck().await;
    case.promote(pool).await;
    if recheck_promotion {
        case.recheck().await;
    }
    gate.release();
    access_lost(&mut socket, case.channel).await;
    case.assert_no_more_delivery(&mut socket).await;
}

#[fukulow_test::test]
async fn subscribe_snapshot_compares_with_the_grant_captured_by_recheck(pool: PgPool) {
    changed_guest_grant(&pool, false).await;
}

#[fukulow_test::test]
async fn pending_recheck_retains_guest_grant_evidence_after_public_promotion(pool: PgPool) {
    changed_guest_grant(&pool, true).await;
}

#[fukulow_test::test]
async fn membership_loss_before_snapshot_denies_then_fallback_closes(pool: PgPool) {
    let case = Subscription::new(&pool, false).await;
    let changes =
        SessionChanges::with_recheck_timing(Duration::from_millis(50), Duration::from_secs(2));
    let fallback = changes.pause_fallback();
    let server = Server::start(crate::app(
        AppState {
            session_changes: changes,
            ..case.f.state.clone()
        },
        Default::default(),
    ))
    .await;
    let mut socket = server.connect(&case.token).await;
    let gate = Snapshot::Before.gate(case.access(), case.channel);
    subscribe(&mut socket, case.channel, 0).await;
    gate.entered().await;
    fallback.entered().await;
    case.deactivate(&pool).await;
    gate.release();
    denied(&mut socket, case.channel).await;
    fallback.release();
    closed(&mut socket, 4003).await;
}

#[fukulow_test::test]
async fn membership_loss_after_snapshot_closes_with_or_without_signal(pool: PgPool) {
    for (snapshot, signal) in [
        (Snapshot::After, false),
        (Snapshot::After, true),
        (Snapshot::Before, true),
    ] {
        let case = Subscription::new(&pool, false).await;
        owner(&pool, &case.f).await;
        let (mut socket, gate) = case.start(snapshot).await;
        if signal {
            let response = request(
                &case.f.app,
                "POST",
                &format!(
                    "/api/v1/orgs/{}/members/{}/deactivate",
                    case.f.organization, case.reader
                ),
                &case.f.token,
                Value::Null,
            )
            .await;
            assert_eq!(response.status(), StatusCode::NO_CONTENT);
        } else {
            case.deactivate(&pool).await;
            gate.release();
        }
        closed(&mut socket, 4003).await;
    }
}

#[fukulow_test::test]
async fn visible_snapshot_preserves_membership_loss_latched_by_recheck(pool: PgPool) {
    let case = Subscription::new(&pool, false).await;
    let gate = Snapshot::After.gate(case.access(), case.channel);
    let subscribing = case.access().subscribe(
        &case.f.state.pool,
        case.f.organization,
        (case.reader, 0),
        case.channel,
    );
    let (watch, ()) = tokio::join!(subscribing, async {
        gate.entered().await;
        case.deactivate(&pool).await;
        case.recheck().await;
        gate.release();
    });
    assert_eq!(
        watch.unwrap().unwrap().status(),
        AccessWatch::MEMBERSHIP_LOST
    );
}

#[fukulow_test::test]
async fn pending_subscribe_preserves_recheck_failure(pool: PgPool) {
    for snapshot in [Snapshot::Before, Snapshot::After] {
        let case = Subscription::new(&pool, false).await;
        let (mut socket, gate) = case.start(snapshot).await;
        let closed_db =
            PgPool::connect_lazy_with(case.f.state.pool.connect_options().as_ref().clone());
        closed_db.close().await;
        case.f
            .state
            .session_changes
            .recheck_subscriptions(&closed_db, case.scope())
            .await;
        gate.release();
        closed(&mut socket, 1011).await;
    }
}

#[fukulow_test::test]
async fn invisible_pending_subscribe_does_not_retire_member_activity(pool: PgPool) {
    let f = fixture(&pool).await;
    let (reader, token) = member(&pool, f.organization).await;
    let hidden = channel(&pool, f.organization, f.member, true).await;
    let access = &f.state.message_delivery.channel_access;
    let auth = extract_auth(f.state.clone(), &token).await;
    let activity = access.activity.register(&auth);
    let notice = Notice::ChannelListChanged;
    access
        .activity
        .publish(
            &f.state.pool,
            f.organization,
            notice.clone(),
            Some(reader),
            None,
            Default::default(),
        )
        .await
        .unwrap();
    assert!(activity.buffered(&notice));
    let gate = Snapshot::Before.gate(access, hidden);
    let subscribing = access.subscribe(&f.state.pool, f.organization, (reader, 0), hidden);
    let (watch, ()) = tokio::join!(subscribing, async {
        gate.entered().await;
        access
            .check(
                &f.state.pool,
                SubscriptionScope::Channel(f.organization, hidden),
            )
            .await
            .unwrap();
        gate.release();
    });
    assert!(watch.unwrap().is_none());
    assert!(
        activity.buffered(&notice),
        "invisible pending subscription retired unrelated activity"
    );
}

#[fukulow_test::test]
async fn successful_subscription_reads_access_exactly_three_times(pool: PgPool) {
    let case = Subscription::new(&pool, false).await;
    let mut socket = case.f.server.connect(&case.token).await;
    subscribe(&mut socket, case.channel, 0).await;
    case.assert_replayed(&mut socket).await;
    assert_eq!(
        case.access().subscribe_hooks.reads.load(Ordering::Relaxed),
        3
    );
}
