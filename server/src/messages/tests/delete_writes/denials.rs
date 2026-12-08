use super::*;
use crate::channels::activity::{Notice, Registration};
use futures_util::FutureExt;

fn expect_activity(observer: &Registration, channel_id: Uuid, seq: i64) {
    assert_eq!(
        observer
            .next()
            .now_or_never()
            .flatten()
            .map(|frame| frame.event),
        Some(Notice::ChannelActivity { channel_id, seq })
    );
}

async fn role(f: &Fixture, actor: Uuid, role: &str) {
    sqlx::query("UPDATE users SET role=$3 WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(actor)
        .bind(role)
        .execute(&f.pool)
        .await
        .unwrap();
}

async fn grant(f: &Fixture, channel: Uuid, actor: Uuid, manager: bool) {
    sqlx::query("INSERT INTO channel_members (organization_id,channel_id,member_id,manager) VALUES ($1,$2,$3,$4)")
        .bind(f.org).bind(channel).bind(actor).bind(manager).execute(&f.pool).await.unwrap();
}

async fn revoke(f: &Fixture, channel: Uuid, actor: Uuid) {
    sqlx::query(
        "DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3",
    )
    .bind(f.org)
    .bind(channel)
    .bind(actor)
    .execute(&f.pool)
    .await
    .unwrap();
}

async fn scoped_denial(
    f: &Fixture,
    actor: Uuid,
    token: &str,
    channel: Uuid,
    message: &Value,
    status: StatusCode,
    code: &str,
) {
    let before = f.snapshot().await;
    let limit = f.state.message_delivery.send_limiter.enforce();
    let sender = (f.org, actor);
    limit.charge(sender).unwrap();
    let remaining = limit.remaining(sender);
    let activity = &f.state.message_delivery.channel_access.activity;
    activity.drained().await;
    let observer =
        activity.register(&crate::channels::tests::extract_auth(f.state.clone(), &f.token).await);
    f.state.message_delivery.flush().await;
    let mut reader = f.state.message_delivery.queue(f.org, (f.actor, 0), 16);
    reader.subscribe(channel);
    error(
        delete(
            &f.app,
            token,
            channel,
            uuid(&message["id"]),
            intent(message),
        )
        .await,
        status,
        code,
    )
    .await;
    assert_eq!(limit.remaining(sender), remaining);
    assert_eq!(f.snapshot().await, before);
    f.state.message_delivery.flush().await;
    assert!(reader.events.try_recv().is_err());
    activity.drained().await;
    tokio::select! {
        biased;
        _ = observer.next() => panic!("denied Delete produced activity"),
        _ = std::future::ready(()) => {}
    }
    // Exercise the same publisher without changing the fixture's Messages.
    activity.message_mutated(f.state.pool.clone(), f.org, channel, 1);
    activity.drained().await;
    expect_activity(&observer, channel, 1);
    limit.advance(std::time::Duration::from_secs(30));
}

#[fukulow_test::test]
async fn delete_public_own_all_roles_and_only_owner_admin_moderate(pool: PgPool) {
    let f = Fixture::new(pool).await;
    for name in ["owner", "admin", "member", "guest"] {
        let (actor, token) = f.member().await;
        role(&f, actor, name).await;
        if name == "guest" {
            grant(&f, f.channel, actor, false).await;
        }
        let own = sent(
            &f.app,
            &token,
            f.channel,
            input(Uuid::new_v4(), "own Message"),
        )
        .await;
        deleted(delete(&f.app, &token, f.channel, uuid(&own["id"]), intent(&own)).await).await;
        let other = f.root().await;
        if matches!(name, "owner" | "admin") {
            deleted(
                delete(
                    &f.app,
                    &token,
                    f.channel,
                    uuid(&other["id"]),
                    intent(&other),
                )
                .await,
            )
            .await;
        } else {
            scoped_denial(
                &f,
                actor,
                &token,
                f.channel,
                &other,
                StatusCode::FORBIDDEN,
                "delete_not_allowed",
            )
            .await;
            deleted(f.delete(&other, &intent(&other)).await).await;
        }
    }
}

#[fukulow_test::test]
async fn delete_private_nonmembers_including_owner_admin_need_grants_then_role_controls_moderation(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    for name in ["owner", "admin", "member", "guest"] {
        let private = Uuid::new_v4();
        channel(&f.pool, f.org, private, f.actor, true).await;
        let (actor, token) = f.member().await;
        role(&f, actor, name).await;
        let other = sent(
            &f.app,
            &f.token,
            private,
            input(Uuid::new_v4(), "private needle"),
        )
        .await;
        scoped_denial(
            &f,
            actor,
            &token,
            private,
            &other,
            StatusCode::NOT_FOUND,
            "channel not found",
        )
        .await;
        grant(&f, private, actor, false).await;
        if name == "guest" {
            // Exercise authorization against an inconsistent grant that normal writes reject.
            let mut tx = f.pool.begin().await.unwrap();
            sqlx::query("ALTER TABLE channel_members DISABLE TRIGGER channel_members_manager")
                .execute(&mut *tx)
                .await
                .unwrap();
            sqlx::query("UPDATE channel_members SET manager=true WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3")
                .bind(f.org).bind(private).bind(actor).execute(&mut *tx).await.unwrap();
            sqlx::query("ALTER TABLE channel_members ENABLE TRIGGER channel_members_manager")
                .execute(&mut *tx)
                .await
                .unwrap();
            tx.commit().await.unwrap();
        }
        let own = sent(&f.app, &token, private, input(Uuid::new_v4(), "own needle")).await;
        deleted(delete(&f.app, &token, private, uuid(&own["id"]), intent(&own)).await).await;
        if matches!(name, "owner" | "admin") {
            deleted(delete(&f.app, &token, private, uuid(&other["id"]), intent(&other)).await)
                .await;
        } else {
            scoped_denial(
                &f,
                actor,
                &token,
                private,
                &other,
                StatusCode::FORBIDDEN,
                "delete_not_allowed",
            )
            .await;
            if name == "member" {
                sqlx::query("UPDATE channel_members SET manager=true WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3")
                    .bind(f.org).bind(private).bind(actor).execute(&f.pool).await.unwrap();
                deleted(delete(&f.app, &token, private, uuid(&other["id"]), intent(&other)).await)
                    .await;
            } else {
                deleted(
                    delete(
                        &f.app,
                        &f.token,
                        private,
                        uuid(&other["id"]),
                        intent(&other),
                    )
                    .await,
                )
                .await;
            }
        }
    }
}

#[fukulow_test::test]
async fn delete_guest_without_public_grant_and_foreign_channel_or_organization_hide_message(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    let root = f.root().await;
    let (guest, token) = f.member().await;
    role(&f, guest, "guest").await;
    scoped_denial(
        &f,
        guest,
        &token,
        f.channel,
        &root,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;

    let foreign = organization(&f.pool).await;
    let foreign_actor = Uuid::new_v4();
    let foreign_token = member(&f.pool, foreign, foreign_actor).await;
    // The same Channel id in both Organizations makes just the Message foreign.
    channel(&f.pool, foreign, f.channel, foreign_actor, false).await;
    let foreign_root = sent(
        &f.app,
        &foreign_token,
        f.channel,
        input(Uuid::new_v4(), "foreign Message"),
    )
    .await;
    let foreign_before = snapshot(&f.pool, foreign).await;
    scoped_denial(
        &f,
        f.actor,
        &f.token,
        f.channel,
        &foreign_root,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    assert_eq!(snapshot(&f.pool, foreign).await, foreign_before);
    deleted(
        delete(
            &f.app,
            &foreign_token,
            f.channel,
            uuid(&foreign_root["id"]),
            intent(&foreign_root),
        )
        .await,
    )
    .await;
    let foreign_path = format!(
        "/api/v1/orgs/{}/channels/{}/messages/{}/delete",
        f.org,
        f.channel,
        uuid(&root["id"])
    );
    let before = f.snapshot().await;
    error(
        request(&f.app, "POST", &foreign_path, &foreign_token, intent(&root)).await,
        StatusCode::NOT_FOUND,
        "organization_unavailable",
    )
    .await;
    let other_channel = Uuid::new_v4();
    channel(&f.pool, f.org, other_channel, f.actor, false).await;
    scoped_denial(
        &f,
        f.actor,
        &f.token,
        other_channel,
        &root,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    scoped_denial(
        &f,
        f.actor,
        &f.token,
        f.channel,
        &json!({"id":Uuid::new_v4(),"version":1}),
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    assert_eq!(f.snapshot().await["messages"], before["messages"]);
    deleted(f.delete(&root, &intent(&root)).await).await;
}

#[fukulow_test::test]
async fn delete_dm_only_sender_even_for_owner_admin_and_peer_may_be_inactive_or_lapsed(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    role(&f, f.actor, "owner").await;
    for name in ["owner", "admin", "member", "guest"] {
        let (peer, token) = f.member().await;
        role(&f, peer, name).await;
        let opened = request(
            &f.app,
            "POST",
            "/api/v1/dms",
            &f.token,
            json!({"member_id":peer}),
        )
        .await;
        assert_eq!(opened.status(), StatusCode::CREATED);
        let dm = uuid(&body(opened).await["id"]);
        let root = sent(&f.app, &f.token, dm, input(Uuid::new_v4(), "DM root")).await;
        let (outsider, outsider_token) = f.member().await;
        role(&f, outsider, name).await;
        scoped_denial(
            &f,
            outsider,
            &outsider_token,
            dm,
            &root,
            StatusCode::NOT_FOUND,
            "channel not found",
        )
        .await;
        scoped_denial(
            &f,
            peer,
            &token,
            dm,
            &root,
            StatusCode::FORBIDDEN,
            "delete_not_allowed",
        )
        .await;
        let own = sent(&f.app, &token, dm, input(Uuid::new_v4(), "DM own")).await;
        deleted(delete(&f.app, &token, dm, uuid(&own["id"]), intent(&own)).await).await;
        let second = sent(&f.app, &f.token, dm, input(Uuid::new_v4(), "DM second")).await;
        sqlx::query("UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2")
            .bind(f.org)
            .bind(peer)
            .execute(&f.pool)
            .await
            .unwrap();
        deleted(delete(&f.app, &f.token, dm, uuid(&root["id"]), intent(&root)).await).await;
        sqlx::query("UPDATE users SET deactivated_at=NULL WHERE organization_id=$1 AND id=$2")
            .bind(f.org)
            .bind(peer)
            .execute(&f.pool)
            .await
            .unwrap();
        scoped_denial(
            &f,
            peer,
            &token,
            dm,
            &own,
            StatusCode::NOT_FOUND,
            "channel not found",
        )
        .await;
        deleted(delete(&f.app, &f.token, dm, uuid(&second["id"]), intent(&second)).await).await;
    }
}

#[fukulow_test::test]
async fn delete_retry_rechecks_revoked_private_grant_and_manager_right(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let private = Uuid::new_v4();
    channel(&f.pool, f.org, private, f.actor, true).await;
    let (actor, token) = f.member().await;
    grant(&f, private, actor, true).await;
    let target = sent(&f.app, &f.token, private, input(Uuid::new_v4(), "managed")).await;
    let op = intent(&target);
    let id = uuid(&target["id"]);
    deleted(delete(&f.app, &token, private, id, op.clone()).await).await;
    sqlx::query("UPDATE channel_members SET manager=false WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3")
        .bind(f.org).bind(private).bind(actor).execute(&f.pool).await.unwrap();
    let before = f.snapshot().await;
    error(
        delete(&f.app, &token, private, id, op.clone()).await,
        StatusCode::FORBIDDEN,
        "delete_not_allowed",
    )
    .await;
    assert_eq!(f.snapshot().await, before);
    revoke(&f, private, actor).await;
    let revoked = f.snapshot().await;
    error(
        delete(&f.app, &token, private, id, op.clone()).await,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    assert_eq!(f.snapshot().await, revoked);
    grant(&f, private, actor, true).await;
    let regranted = f.snapshot().await;
    deleted(delete(&f.app, &token, private, id, op).await).await;
    assert_eq!(f.snapshot().await, regranted);
}

#[fukulow_test::test]
async fn delete_rechecks_membership_revision_and_deactivation_after_preflight(pool: PgPool) {
    let f = Fixture::new(pool).await;
    for deactivate in [false, true] {
        let (actor, token) = f.member().await;
        let target = sent(
            &f.app,
            &token,
            f.channel,
            input(Uuid::new_v4(), "own before revision"),
        )
        .await;
        let op = intent(&target);
        let id = uuid(&target["id"]);
        let gate = history::pause_delete_preflight(uuid(&op["operation_id"]));
        let delivery = &f.state.message_delivery;
        delivery.flush().await;
        let mut reader = delivery.queue(f.org, (f.actor, 0), 16);
        reader.subscribe(f.channel);
        let activity = &delivery.channel_access.activity;
        activity.drained().await;
        let observer = activity
            .register(&crate::channels::tests::extract_auth(f.state.clone(), &f.token).await);
        let writer = {
            let (app, token, channel, op) = (f.app.clone(), token.clone(), f.channel, op.clone());
            tokio::spawn(async move { delete(&app, &token, channel, id, op).await })
        };
        gate.entered().await;
        set_deactivated(&f, actor, true).await;
        if !deactivate {
            set_deactivated(&f, actor, false).await;
        }
        let before = f.snapshot().await;
        gate.release();
        error(
            writer.await.unwrap(),
            StatusCode::NOT_FOUND,
            "organization_unavailable",
        )
        .await;
        assert_eq!(f.snapshot().await, before);
        delivery.flush().await;
        assert!(
            matches!(
                reader.events.try_recv(),
                Err(tokio::sync::mpsc::error::TryRecvError::Empty)
            ),
            "expected a quiet live queue after denied Delete"
        );
        activity.drained().await;
        tokio::select! {
            biased;
            _ = observer.next() => panic!("denied Delete produced activity"),
            _ = std::future::ready(()) => {}
        }
        if deactivate {
            scoped_denial(
                &f,
                actor,
                &token,
                f.channel,
                &target,
                StatusCode::NOT_FOUND,
                "organization_unavailable",
            )
            .await;
            set_deactivated(&f, actor, false).await;
        }
        let accepted = deleted(delete(&f.app, &token, f.channel, id, op).await).await;
        delivery.flush().await;
        assert_eq!(
            reader.events.try_recv().unwrap().seq,
            accepted.outcome_version
        );
        activity.drained().await;
        expect_activity(&observer, f.channel, accepted.outcome_version);
    }
}

async fn set_deactivated(f: &Fixture, actor: Uuid, deactivated: bool) {
    sqlx::query("UPDATE users SET deactivated_at=CASE WHEN $3 THEN now() END WHERE organization_id=$1 AND id=$2")
        .bind(f.org).bind(actor).bind(deactivated).execute(&f.pool).await.unwrap();
}

#[fukulow_test::test]
async fn delete_refusal_order_session_input_organization_generation_rights(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let target = f.root().await;
    let target_id = uuid(&target["id"]);
    let generation = uuid(&target["history_generation"]);
    let path = format!(
        "/api/v1/orgs/{}/channels/{}/messages/{target_id}/delete",
        f.org, f.channel
    );
    let bad_path = path.replace(&target_id.to_string(), "invalid");
    let bad_org = path.replace(&f.org.to_string(), "invalid");
    let org = organization(&f.pool).await;
    let outsider = member(&f.pool, org, Uuid::new_v4()).await;
    let (_, reader) = f.member().await;
    let before = f.snapshot().await;
    let op = intent(&target);
    let mut bad_version = op.clone();
    bad_version["expected_version"] = json!(0);
    let unknown_session = "x".repeat(64);
    error(
        request(&f.app, "POST", &path, &unknown_session, json!({})).await,
        StatusCode::UNAUTHORIZED,
        "invalid credentials",
    )
    .await;
    error(
        request(&f.app, "POST", &bad_org, &unknown_session, op.clone()).await,
        StatusCode::UNAUTHORIZED,
        "invalid credentials",
    )
    .await;
    for (path, input) in [
        (&bad_path, op.clone()),
        (&path, json!({})),
        (&path, bad_version),
    ] {
        let response = request(&f.app, "POST", path, &outsider, input).await;
        assert_eq!(
            response.status(),
            StatusCode::BAD_REQUEST,
            "{path}: {}",
            body(response).await
        );
    }
    error(
        request(&f.app, "POST", &path, &outsider, op.clone()).await,
        StatusCode::NOT_FOUND,
        "organization_unavailable",
    )
    .await;
    let mut stale = op.clone();
    stale["history_generation"] = json!(Uuid::new_v4());
    error(
        request(&f.app, "POST", &path, &reader, stale).await,
        StatusCode::CONFLICT,
        "history_generation_changed",
    )
    .await;
    let mut current = op;
    current["history_generation"] = json!(generation);
    error(
        request(&f.app, "POST", &path, &reader, current.clone()).await,
        StatusCode::FORBIDDEN,
        "delete_not_allowed",
    )
    .await;
    assert_eq!(f.snapshot().await, before);
    deleted(f.delete(&target, &current).await).await;
}
