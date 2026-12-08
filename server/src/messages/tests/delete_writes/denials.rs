use super::*;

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
    token: &str,
    channel: Uuid,
    message: &Value,
    status: StatusCode,
    code: &str,
) {
    let before = f.snapshot().await;
    let limit = f.state.message_delivery.send_limiter.enforce();
    let buckets = limit.buckets();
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
    assert_eq!(limit.buckets(), buckets);
    assert_eq!(f.snapshot().await, before);
    f.state.message_delivery.flush().await;
    assert!(reader.events.try_recv().is_err());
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
            &token,
            private,
            &other,
            StatusCode::NOT_FOUND,
            "channel not found",
        )
        .await;
        grant(&f, private, actor, false).await;
        let own = sent(&f.app, &token, private, input(Uuid::new_v4(), "own needle")).await;
        deleted(delete(&f.app, &token, private, uuid(&own["id"]), intent(&own)).await).await;
        if matches!(name, "owner" | "admin") {
            deleted(delete(&f.app, &token, private, uuid(&other["id"]), intent(&other)).await)
                .await;
        } else {
            scoped_denial(
                &f,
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
        &token,
        f.channel,
        &root,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;

    let foreign = organization(&f.pool).await;
    let foreign_token = member(&f.pool, foreign, Uuid::new_v4()).await;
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
        &f.token,
        other_channel,
        &root,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    scoped_denial(
        &f,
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
        scoped_denial(
            &f,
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
        if deactivate {
            scoped_denial(
                &f,
                &token,
                f.channel,
                &target,
                StatusCode::NOT_FOUND,
                "organization_unavailable",
            )
            .await;
            set_deactivated(&f, actor, false).await;
        }
        deleted(delete(&f.app, &token, f.channel, id, op).await).await;
    }
}

async fn set_deactivated(f: &Fixture, actor: Uuid, deactivated: bool) {
    sqlx::query("UPDATE users SET deactivated_at=CASE WHEN $3 THEN now() END WHERE organization_id=$1 AND id=$2")
        .bind(f.org).bind(actor).bind(deactivated).execute(&f.pool).await.unwrap();
}
