use super::*;

#[derive(Clone, Copy)]
enum AccessLoss {
    PrivateGrant,
    Membership,
    DmGrant,
}

impl AccessLoss {
    async fn apply(self, f: &Fixture, channel: Uuid, member: Uuid) -> &'static str {
        match self {
            Self::Membership => {
                crate::auth::set_member_active_for_test(&f.pool, f.org, member, false).await;
                "organization_unavailable"
            }
            Self::PrivateGrant | Self::DmGrant => {
                // A DM's retained pair is immutable. Removing the actor's grant
                // ends current participation without rewriting the pair.
                let mut tx = f.pool.begin().await.unwrap();
                if matches!(self, Self::DmGrant) {
                    sqlx::query(
                        "DELETE FROM dm_discovery WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3",
                    )
                    .bind(f.org)
                    .bind(channel)
                    .bind(member)
                    .execute(&mut *tx)
                    .await
                    .unwrap();
                }
                let result = sqlx::query(
                    "DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3",
                )
                .bind(f.org)
                .bind(channel)
                .bind(member)
                .execute(&mut *tx)
                .await
                .unwrap();
                assert_eq!(result.rows_affected(), 1);
                tx.commit().await.unwrap();
                "channel not found"
            }
        }
    }
}

async fn assert_denied_after_admission(pool: PgPool, loss: AccessLoss) {
    let f = Fixture::new(pool).await;
    let (member, token) = f.new_member().await;
    let (channel, message) = match loss {
        AccessLoss::PrivateGrant => {
            let private = Uuid::new_v4();
            channel(&f.pool, f.org, private, f.actor, true).await;
            f.grant(private, member).await;
            (private, create(&f.app, &f.token, private).await)
        }
        AccessLoss::Membership => (f.channel, f.message),
        AccessLoss::DmGrant => denials::dm(&f, member).await,
    };

    let delivery = &f.state.message_delivery;
    delivery.flush().await;
    let mut queue = delivery.queue(f.org, (f.actor, 0), 8);
    queue.subscribe(channel);
    let before = snapshot(&f.pool, f.org, channel).await;
    let add = intent(member, "👍", true);
    let admission = delivery.admission();
    let slot = admission.acquire(f.org, channel, None).await.unwrap();
    let parked = {
        let (app, token, add) = (f.app.clone(), token.clone(), add.clone());
        tokio::spawn(async move { react(&app, &token, channel, message, &add).await })
    };
    // A reservation exists only after the read-only access check and charge.
    crate::test_support::eventually(Duration::from_secs(3), || admission.queued_sends() == 1).await;
    let code = loss.apply(&f, channel, member).await;
    drop(slot);
    error(parked.await.unwrap(), StatusCode::NOT_FOUND, code).await;
    assert_eq!(snapshot(&f.pool, f.org, channel).await, before);
    delivery.flush().await;
    assert!(queue.events.try_recv().is_err());

    match loss {
        AccessLoss::PrivateGrant => f.grant(channel, member).await,
        AccessLoss::Membership => {
            crate::auth::set_member_active_for_test(&f.pool, f.org, member, true).await;
        }
        AccessLoss::DmGrant => {
            let renewed = request(
                &f.app,
                "POST",
                "/api/v1/dms",
                &f.token,
                json!({"member_id": member, "renew": true}),
            )
            .await;
            assert_eq!(renewed.status(), StatusCode::OK);
            assert_eq!(body(renewed).await["id"], json!(channel));
        }
    }
    // The same key must now commit a fresh Reaction and publish its position.
    let recovered = accepted(react(&f.app, &token, channel, message, &add).await).await;
    assert_eq!(recovered.operation_event_seq, Some(2));
    delivery.flush().await;
    let frame = queue.events.try_recv().unwrap();
    let event: Value = serde_json::from_str(frame.frame.as_str()).unwrap();
    assert_eq!(event["operation_id"], add["operation_id"]);
    assert_eq!(event["seq"], 2);
    assert!(queue.events.try_recv().is_err());
}

#[fukulow_test::test]
async fn reaction_rechecks_revoked_private_grant_after_preflight(pool: PgPool) {
    assert_denied_after_admission(pool, AccessLoss::PrivateGrant).await;
}

#[fukulow_test::test]
async fn reaction_rechecks_deactivated_member_after_preflight(pool: PgPool) {
    assert_denied_after_admission(pool, AccessLoss::Membership).await;
}

#[fukulow_test::test]
async fn reaction_add_rechecks_lost_dm_grant_after_preflight(pool: PgPool) {
    assert_denied_after_admission(pool, AccessLoss::DmGrant).await;
}
