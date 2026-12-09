use super::*;
use std::time::Duration;

async fn denied(
    f: &Fixture,
    (actor, token): (Uuid, &str),
    channel: Uuid,
    target: &Value,
    op: Value,
    (status, code, paid): (StatusCode, &str, bool),
) {
    let mut queue = f.queue(channel).await;
    let limit = f.state.message_delivery.send_limiter.enforce();
    let sender = (f.org, actor);
    limit.charge(sender).unwrap();
    let remaining = limit.remaining(sender);
    let before = f.snapshot().await;
    error(
        edit(&f.app, token, channel, uuid(&target["id"]), op).await,
        status,
        code,
    )
    .await;
    assert_eq!(limit.remaining(sender), remaining - u64::from(paid));
    assert_eq!(f.snapshot().await, before);
    f.assert_quiet(&mut queue).await;
    limit.advance(Duration::from_secs(30));
}

const HIDDEN: (StatusCode, &str, bool) = (StatusCode::NOT_FOUND, "channel not found", false);
const OTHER: (StatusCode, &str, bool) = (StatusCode::FORBIDDEN, "edit_not_allowed", false);

#[fukulow_test::test]
async fn edit_rights_every_role_and_channel_kind(pool: PgPool) {
    let f = Fixture::new(pool).await;
    f.role(f.actor, "owner").await;
    for role in ["owner", "admin", "member", "guest"] {
        let (actor, token) = f.member().await;
        f.role(actor, role).await;
        let private = f.private().await;
        let dm = f.dm(actor).await;
        for channel in [f.channel, private, dm] {
            let target = f.post(&f.token, channel, "another Member wrote this").await;
            let op = intent(&target, "cross-author replacement");
            if channel == private || channel == f.channel && role == "guest" {
                denied(&f, (actor, &token), channel, &target, op.clone(), HIDDEN).await;
                f.grant(channel, actor, channel == private && role == "member")
                    .await;
            }
            denied(&f, (actor, &token), channel, &target, op.clone(), OTHER).await;
            edited(edit(&f.app, &f.token, channel, uuid(&target["id"]), op).await).await;
            let own = f.post(&token, channel, "own body").await;
            let changed = edited(
                edit(
                    &f.app,
                    &token,
                    channel,
                    uuid(&own["id"]),
                    intent(&own, "own updated"),
                )
                .await,
            )
            .await;
            assert_eq!(changed.message.body.as_deref(), Some("own updated"));
        }
        let (outsider, outside_token) = f.member().await;
        f.role(outsider, role).await;
        let own = f.post(&token, dm, "only the pair sees this").await;
        let op = intent(&own, "new within pair");
        denied(&f, (outsider, &outside_token), dm, &own, op.clone(), HIDDEN).await;
        edited(edit(&f.app, &token, dm, uuid(&own["id"]), op).await).await;
    }
}

#[fukulow_test::test]
async fn edit_hides_foreign_unknown_wrong_channel_and_revoked_targets(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let target = f.root().await;
    let foreign = organization(&f.pool).await;
    let foreign_actor = Uuid::new_v4();
    let foreign_token = member(&f.pool, foreign, foreign_actor).await;
    channel(&f.pool, foreign, f.channel, foreign_actor, false).await;
    let foreign_target = f.post(&foreign_token, f.channel, "foreign oldneedle").await;
    let foreign_before = snapshot(&f.pool, foreign).await;
    let op = intent(&foreign_target, "changed");
    denied(
        &f,
        (f.actor, &f.token),
        f.channel,
        &foreign_target,
        op.clone(),
        HIDDEN,
    )
    .await;
    assert_eq!(snapshot(&f.pool, foreign).await, foreign_before);
    edited(
        edit(
            &f.app,
            &foreign_token,
            f.channel,
            uuid(&foreign_target["id"]),
            op,
        )
        .await,
    )
    .await;

    let private = f.private().await;
    denied(
        &f,
        (f.actor, &f.token),
        private,
        &target,
        intent(&target, "mismatched Channel"),
        HIDDEN,
    )
    .await;
    let unknown = json!({"id":Uuid::new_v4(),"version":1});
    denied(
        &f,
        (f.actor, &f.token),
        f.channel,
        &unknown,
        intent(&unknown, "unknown"),
        HIDDEN,
    )
    .await;
    edited(f.edit(&target, &intent(&target, "authorized")).await).await;

    let (actor, token) = f.member().await;
    f.grant(private, actor, false).await;
    let target = f.post(&token, private, "before revoke").await;
    let op = intent(&target, "first Edit");
    let first = edited(edit(&f.app, &token, private, uuid(&target["id"]), op.clone()).await).await;
    sqlx::query(
        "DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3",
    )
    .bind(f.org)
    .bind(private)
    .bind(actor)
    .execute(&f.pool)
    .await
    .unwrap();
    denied(&f, (actor, &token), private, &target, op.clone(), HIDDEN).await;
    let current = json!(first.message);
    denied(
        &f,
        (actor, &token),
        private,
        &current,
        intent(&current, "new Edit"),
        HIDDEN,
    )
    .await;
    f.grant(private, actor, false).await;
    let retry = edited(edit(&f.app, &token, private, uuid(&target["id"]), op).await).await;
    assert_eq!(json!(retry), json!(first));
}

#[fukulow_test::test]
async fn edit_requires_current_dm_peer(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (peer, peer_token) = f.member().await;
    let dm = f.dm(peer).await;
    let target = f.post(&f.token, dm, "before peer loss").await;
    let own = f.post(&peer_token, dm, "before own lapse").await;
    let op = intent(&target, "edited before peer loss");
    let first = edited(edit(&f.app, &f.token, dm, uuid(&target["id"]), op.clone()).await).await;
    let current = json!(first.message);
    f.deactivate(peer, true).await;
    for (active, code) in [
        (false, "dm_peer_deactivated"),
        (true, "dm_peer_access_lapsed"),
    ] {
        if active {
            f.deactivate(peer, false).await;
            denied(
                &f,
                (peer, &peer_token),
                dm,
                &own,
                intent(&own, "lapsed sender"),
                HIDDEN,
            )
            .await;
        }
        for body in ["denied replacement", "edited before peer loss"] {
            denied(
                &f,
                (f.actor, &f.token),
                dm,
                &current,
                intent(&current, body),
                (StatusCode::CONFLICT, code, true),
            )
            .await;
        }
        let retry = edited(edit(&f.app, &f.token, dm, uuid(&target["id"]), op.clone()).await).await;
        assert_eq!(json!(retry), json!(first));
    }
    let renewal = request(
        &f.app,
        "POST",
        "/api/v1/dms",
        &f.token,
        json!({"member_id":peer,"renew":true}),
    )
    .await;
    let status = renewal.status();
    assert!(status.is_success(), "{}", body(renewal).await);
    for text in ["edited before peer loss", "edited after renewal"] {
        edited(
            edit(
                &f.app,
                &f.token,
                dm,
                uuid(&target["id"]),
                intent(&current, text),
            )
            .await,
        )
        .await;
    }
}

#[fukulow_test::test]
async fn edit_rechecks_stale_and_inactive_membership_after_preflight(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let limit = f.state.message_delivery.send_limiter.enforce();
    for active in [true, false] {
        let (actor, token) = f.member().await;
        let target = f.post(&token, f.channel, "before revision change").await;
        let op = intent(&target, "after revision change");
        let gate = history::pause_edit_preflight(uuid(&op["operation_id"]));
        let mut queue = f.queue(f.channel).await;
        let writer = spawn_edit(&f.app, &token, f.channel, &target, op.clone());
        gate.entered().await;
        f.deactivate(actor, true).await;
        if active {
            f.deactivate(actor, false).await;
        }
        let before = f.snapshot().await;
        let remaining = limit.remaining((f.org, actor));
        gate.release();
        error(
            writer.await.unwrap(),
            StatusCode::NOT_FOUND,
            "organization_unavailable",
        )
        .await;
        assert_eq!(limit.remaining((f.org, actor)), remaining - 1);
        assert_eq!(f.snapshot().await, before);
        f.assert_quiet(&mut queue).await;
        if !active {
            denied(
                &f,
                (actor, &token),
                f.channel,
                &target,
                op.clone(),
                (StatusCode::NOT_FOUND, "organization_unavailable", false),
            )
            .await;
            f.deactivate(actor, false).await;
        }
        edited(edit(&f.app, &token, f.channel, uuid(&target["id"]), op).await).await;
    }
}

#[fukulow_test::test]
async fn edit_orders_input_scope_generation_rights_archive_deleted_and_version(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let target = f.root().await;
    let (viewer, token) = f.member().await;
    let foreign = organization(&f.pool).await;
    let outsider = member(&f.pool, foreign, Uuid::new_v4()).await;
    let path = format!(
        "/api/v1/orgs/{}/channels/{}/messages/{}/edit",
        f.org,
        f.channel,
        uuid(&target["id"])
    );
    let op = intent(&target, "replacement");
    let before = f.snapshot().await;
    error(
        request(&f.app, "POST", &path, "invalid", json!({})).await,
        StatusCode::UNAUTHORIZED,
        "invalid credentials",
    )
    .await;
    for invalid in ["".into(), " \t".into(), "x\0y".into(), "🙂".repeat(4001)] {
        let mut invalid_intent = op.clone();
        invalid_intent["body"] = json!(invalid);
        assert_error(
            request(&f.app, "POST", &path, &outsider, invalid_intent).await,
            StatusCode::BAD_REQUEST,
        )
        .await;
    }
    error(
        request(&f.app, "POST", &path, &outsider, op.clone()).await,
        StatusCode::NOT_FOUND,
        "organization_unavailable",
    )
    .await;
    assert_eq!(f.snapshot().await, before);

    let mut stale = op.clone();
    stale["history_generation"] = json!(Uuid::new_v4());
    denied(
        &f,
        (viewer, &token),
        f.channel,
        &target,
        stale,
        (StatusCode::CONFLICT, "history_generation_changed", false),
    )
    .await;
    denied(&f, (viewer, &token), f.channel, &target, op.clone(), OTHER).await;

    let current = edited(f.edit(&target, &op).await).await;
    denied(
        &f,
        (f.actor, &f.token),
        f.channel,
        &target,
        intent(&target, "stale"),
        (StatusCode::CONFLICT, "version_conflict", false),
    )
    .await;
    let id = current.message.id;
    let scope = format!("/api/v1/channels/{}", f.channel);
    let response = request(
        &f.app,
        "POST",
        &format!("{scope}/messages/{id}/delete"),
        &f.token,
        json!({"operation_id":Uuid::new_v4(),"expected_version":current.message.version}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    f.role(f.actor, "owner").await;
    let archived = request(&f.app, "PATCH", &scope, &f.token, json!({"archived":true})).await;
    assert_eq!(archived.status(), StatusCode::NO_CONTENT);
    denied(
        &f,
        (f.actor, &f.token),
        f.channel,
        &target,
        intent(&target, "archived wins"),
        (StatusCode::CONFLICT, "channel_archived", false),
    )
    .await;
    let retry = edited(f.edit(&target, &op).await).await;
    assert!(retry.message.deleted);
    assert_eq!(retry.outcome_version, current.outcome_version);
    assert_eq!(
        request(&f.app, "PATCH", &scope, &f.token, json!({"archived":false}))
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    denied(
        &f,
        (f.actor, &f.token),
        f.channel,
        &target,
        intent(&target, "deleted wins"),
        (StatusCode::CONFLICT, "message_deleted", false),
    )
    .await;
}
