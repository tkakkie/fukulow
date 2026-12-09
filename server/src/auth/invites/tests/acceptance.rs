use super::{management::snapshot, *};
use crate::auth::activity::{ActivityChange, ActivityChanges, Capture, ChangeScope, ChannelChange};
use sqlx::{PgConnection, PgPool};
use std::{sync::Arc, time::Duration};
use tokio::sync::mpsc::{self, UnboundedSender};

#[derive(Debug, PartialEq, Eq)]
enum Signal {
    Directory(Uuid, Uuid),
    Membership(Uuid, Uuid),
}

struct AcceptanceSignals(UnboundedSender<Signal>);

impl ActivityChanges for AcceptanceSignals {
    fn channel(&self, _: PgPool, _: Uuid, _: ChannelChange) {
        panic!("Invite acceptance cannot signal a Channel change");
    }

    fn capture<'a>(
        &'a self,
        _: &'a mut PgConnection,
        org: Uuid,
        member: Uuid,
        scope: ChangeScope,
    ) -> Capture<'a> {
        assert!(matches!(scope, ChangeScope::Membership));
        let change: Box<dyn ActivityChange> = Box::new(MembershipSignal {
            sender: self.0.clone(),
            signal: Signal::Membership(org, member),
        });
        Box::pin(std::future::ready(Ok(change)))
    }

    fn directory(&self, _: PgPool, org: Uuid, member: Uuid) {
        self.0.send(Signal::Directory(org, member)).unwrap();
    }
}

struct MembershipSignal {
    sender: UnboundedSender<Signal>,
    signal: Signal,
}

impl ActivityChange for MembershipSignal {
    fn retire(&mut self) {}

    fn committed(self: Box<Self>, _: PgPool) {
        self.sender.send(self.signal).unwrap();
    }
}

#[fukulow_test::test]
async fn cancelled_invite_acceptance_still_commits_and_signals(pool: PgPool) {
    let other = org_fn(&pool).await;
    for reactivate in [false, true] {
        let org = org(&pool).await;
        let (_, _, _, owner) = account(&pool, org, Role::Owner).await;
        let (recipient, previous_member, email, token) =
            account(&pool, if reactivate { org } else { other }, Role::Member).await;
        let state = AppState::for_test(pool.clone()).await;
        let app = crate::app(state.clone(), Default::default());
        if reactivate {
            deactivate_member(&state, org, recipient).await.unwrap();
        }
        let invitation = invite(&app, org, &owner, &email, Role::Guest).await;
        let invite_id: Uuid = serde_json::from_value(invitation["id"].clone()).unwrap();
        let (sender, mut signals) = mpsc::unbounded_channel();
        state
            .session_changes
            .set_activity(Arc::new(AcceptanceSignals(sender)));

        let mut lock = pool.begin().await.unwrap();
        let blocker: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *lock)
            .await
            .unwrap();
        organizations::lock_organization(&mut lock, org)
            .await
            .unwrap();
        let pending = tokio::spawn({
            let app = app.clone();
            async move {
                req(
                    &app,
                    "POST",
                    &format!("/api/v1/orgs/{org}/invites/accept"),
                    Some(&token),
                    accept_input(&invitation, &email),
                )
                .await
            }
        });
        wait_blocked(
            &pool,
            Blocked::LockQueryBehind(
                "SELECT organization_id FROM organizations%FOR NO KEY UPDATE",
                blocker,
            ),
            Count::Exactly(1),
            Duration::from_secs(10),
        )
        .await;
        pending.abort();
        assert!(pending.await.unwrap_err().is_cancelled());
        assert_eq!(signals.try_recv(), Err(mpsc::error::TryRecvError::Empty));
        lock.commit().await.unwrap();

        let signal = tokio::time::timeout(Duration::from_secs(10), signals.recv())
            .await
            .expect("cancelled Invite acceptance did not emit its post-commit signal")
            .unwrap();
        let (member, role): (Uuid, Role) = sqlx::query_as(
            "SELECT id, role FROM users WHERE organization_id=$1 AND account_id=$2 AND deactivated_at IS NULL",
        )
        .bind(org)
        .bind(recipient)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(role, Role::Guest);
        if reactivate {
            assert_eq!(member, previous_member);
            assert_eq!(signal, Signal::Membership(org, member));
        } else {
            assert_eq!(signal, Signal::Directory(org, member));
        }
        let consumed: bool = sqlx::query_scalar(
            "SELECT accepted_at IS NOT NULL FROM invites WHERE organization_id=$1 AND id=$2",
        )
        .bind(org)
        .bind(invite_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(consumed);
    }
}

#[fukulow_test::test]
async fn invite_issuer_denial_precedes_signed_in_account_mismatch(pool: PgPool) {
    let org = org(&pool).await;
    let (issuer, _, _, admin) = account(&pool, org, Role::Admin).await;
    let other = org_fn(&pool).await;
    let (_, _, _, recipient) = account(&pool, other, Role::Member).await;
    let (_, _, invited_email, _) = account(&pool, other, Role::Member).await;
    let state = AppState::for_test(pool.clone()).await;
    let app = crate::app(state.clone(), Default::default());
    let invitation = invite(&app, org, &admin, &invited_email, Role::Member).await;
    deactivate_member(&state, org, issuer).await.unwrap();

    let before = snapshot(&pool).await;
    let response = req(
        &app,
        "POST",
        &format!("/api/v1/orgs/{org}/invites/accept"),
        Some(&recipient),
        accept_input(&invitation, &invited_email),
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        body(response).await,
        json!({"error":"invite_issuer_unauthorized"})
    );
    assert_eq!(snapshot(&pool).await, before);
}
