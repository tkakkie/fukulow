use super::*;
use crate::auth::{ApiJson, SessionFirstOrganizationAuth};

async fn denied_both(
    f: &Fixture,
    channel: Uuid,
    message: Uuid,
    member_id: Uuid,
    token: &str,
    status: StatusCode,
    code: &str,
) {
    let before = snapshot(&f.pool, f.org, channel).await;
    let delivery = &f.state.message_delivery;
    delivery.flush().await;
    let mut queue = delivery.queue(f.org, (f.actor, 0), 8);
    queue.subscribe(channel);
    for present in [true, false] {
        error(
            react(
                &f.app,
                token,
                channel,
                message,
                &intent(member_id, "👍", present),
            )
            .await,
            status,
            code,
        )
        .await;
    }
    delivery.flush().await;
    assert!(queue.events.try_recv().is_err());
    assert_eq!(snapshot(&f.pool, f.org, channel).await, before);
}

#[fukulow_test::test]
async fn reaction_denies_foreign_organization_and_wrong_channel_message(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let foreign = organization(&f.pool).await;
    let foreign_id = Uuid::new_v4();
    let foreign_token = member(&f.pool, foreign, foreign_id).await;
    denied_both(
        &f,
        f.channel,
        f.message,
        foreign_id,
        &foreign_token,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    let response = request(
        &f.app,
        "POST",
        &format!(
            "/api/v1/orgs/{}/channels/{}/messages/{}/reactions",
            f.org, f.channel, f.message
        ),
        &foreign_token,
        intent(foreign_id, "👍", true),
    )
    .await;
    error(response, StatusCode::NOT_FOUND, "organization_unavailable").await;
    let other = Uuid::new_v4();
    channel(&f.pool, f.org, other, f.actor, false).await;
    denied_both(
        &f,
        other,
        f.message,
        f.actor,
        &f.token,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    assert_eq!(
        accepted(f.react(&intent(f.actor, "👍", true)).await)
            .await
            .operation_event_seq,
        Some(2)
    );
}

#[fukulow_test::test]
async fn reaction_denies_private_nonmember_and_revoked_grant(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let private = Uuid::new_v4();
    channel(&f.pool, f.org, private, f.actor, true).await;
    let message = create(&f.app, &f.token, private).await;
    let (other, token) = f.new_member().await;
    denied_both(
        &f,
        private,
        message,
        other,
        &token,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    f.grant(private, other).await;
    let add = intent(other, "👍", true);
    assert_eq!(
        accepted(react(&f.app, &token, private, message, &add).await)
            .await
            .operation_event_seq,
        Some(2)
    );
    sqlx::query(
        "DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3",
    )
    .bind(f.org)
    .bind(private)
    .bind(other)
    .execute(&f.pool)
    .await
    .unwrap();
    denied_both(
        &f,
        private,
        message,
        other,
        &token,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    error(
        react(&f.app, &token, private, message, &add).await,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
}

#[fukulow_test::test]
async fn reaction_denies_guest_without_grant_and_accepts_granted_guest(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (guest, token) = f.new_member().await;
    sqlx::query("UPDATE users SET role='guest' WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(guest)
        .execute(&f.pool)
        .await
        .unwrap();
    denied_both(
        &f,
        f.channel,
        f.message,
        guest,
        &token,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    f.grant(f.channel, guest).await;
    for (present, position) in [(true, 2), (false, 3)] {
        let response = react(
            &f.app,
            &token,
            f.channel,
            f.message,
            &intent(guest, "👍", present),
        )
        .await;
        assert_eq!(accepted(response).await.operation_event_seq, Some(position));
    }
}

pub(super) async fn dm(f: &Fixture, peer: Uuid) -> (Uuid, Uuid) {
    let response = request(
        &f.app,
        "POST",
        "/api/v1/dms",
        &f.token,
        json!({"member_id":peer}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let channel = serde_json::from_value(body(response).await["id"].clone()).unwrap();
    (channel, create(&f.app, &f.token, channel).await)
}

#[fukulow_test::test]
async fn reaction_denies_dm_nonparticipant(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (peer, peer_token) = f.new_member().await;
    let (dm, message) = dm(&f, peer).await;
    let (other, token) = f.new_member().await;
    denied_both(
        &f,
        dm,
        message,
        other,
        &token,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    assert_eq!(
        accepted(react(&f.app, &peer_token, dm, message, &intent(peer, "👍", true)).await)
            .await
            .operation_event_seq,
        Some(2)
    );
}

#[fukulow_test::test]
async fn reaction_dm_peer_eligibility_applies_only_to_new_adds(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (peer, _) = f.new_member().await;
    let (dm, message) = dm(&f, peer).await;
    let add = intent(f.actor, "👍", true);
    let eye = "😮";
    let react_dm = async |intent: &Value| react(&f.app, &f.token, dm, message, intent).await;
    assert_eq!(
        accepted(react_dm(&add).await).await.operation_event_seq,
        Some(2)
    );
    assert_eq!(
        accepted(react_dm(&intent(f.actor, eye, true)).await)
            .await
            .operation_event_seq,
        Some(3)
    );
    for (sql, code, emoji, position) in [
        (
            "UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2",
            "dm_peer_deactivated",
            "👍",
            4,
        ),
        (
            "UPDATE users SET deactivated_at=NULL WHERE organization_id=$1 AND id=$2",
            "dm_peer_access_lapsed",
            eye,
            5,
        ),
    ] {
        sqlx::query(sql)
            .bind(f.org)
            .bind(peer)
            .execute(&f.pool)
            .await
            .unwrap();
        let before = snapshot(&f.pool, f.org, dm).await;
        error(
            react_dm(&intent(f.actor, emoji, true)).await,
            StatusCode::CONFLICT,
            code,
        )
        .await;
        assert_eq!(
            accepted(react_dm(&add).await).await.operation_event_seq,
            Some(2)
        );
        assert_eq!(snapshot(&f.pool, f.org, dm).await, before);
        assert_eq!(
            accepted(react_dm(&intent(f.actor, emoji, false)).await)
                .await
                .operation_event_seq,
            Some(position)
        );
    }
}

#[fukulow_test::test]
async fn reaction_denies_inactive_and_stale_membership(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (other, token) = f.new_member().await;
    let auth = membership::captured_auth(&f.pool, &token).await;
    assert_eq!(
        accepted(
            react(
                &f.app,
                &token,
                f.channel,
                f.message,
                &intent(other, "👍", true)
            )
            .await
        )
        .await
        .operation_event_seq,
        Some(2)
    );
    for (sql, inactive) in [
        (
            "UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2",
            true,
        ),
        (
            "UPDATE users SET deactivated_at=NULL WHERE organization_id=$1 AND id=$2",
            false,
        ),
    ] {
        sqlx::query(sql)
            .bind(f.org)
            .bind(other)
            .execute(&f.pool)
            .await
            .unwrap();
        let before = f.snapshot().await;
        if inactive {
            denied_both(
                &f,
                f.channel,
                f.message,
                other,
                &token,
                StatusCode::NOT_FOUND,
                "organization_unavailable",
            )
            .await;
        }
        for present in [true, false] {
            let response = crate::messages::reactions::handlers::set_reaction(
                State(f.state.clone()),
                SessionFirstOrganizationAuth(Some(auth.clone())),
                Ok(Path((f.org, f.channel, f.message))),
                ApiJson(serde_json::from_value(intent(other, "👍", present)).unwrap()),
            )
            .await
            .unwrap_err()
            .into_response();
            error(response, StatusCode::NOT_FOUND, "organization_unavailable").await;
        }
        assert_eq!(f.snapshot().await, before);
    }
    assert_eq!(
        accepted(
            react(
                &f.app,
                &token,
                f.channel,
                f.message,
                &intent(other, "👍", false)
            )
            .await
        )
        .await
        .operation_event_seq,
        Some(3)
    );
}

#[fukulow_test::test]
async fn reaction_denies_another_members_reaction_and_checks_input_order(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (other, _) = f.new_member().await;
    let mut wrong = intent(other, "unknown", true);
    let before = f.snapshot().await;
    for present in [true, false] {
        wrong["present"] = json!(present);
        error(
            f.react(&wrong).await,
            StatusCode::FORBIDDEN,
            "reaction_not_own",
        )
        .await;
    }
    let path = |org: &str| {
        format!(
            "/api/v1/orgs/{org}/channels/{}/messages/{}/reactions",
            f.channel, f.message
        )
    };
    assert_eq!(
        request(&f.app, "POST", &path("invalid"), &"d".repeat(64), json!({}))
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        request(&f.app, "POST", &path("invalid"), &f.token, json!({}))
            .await
            .status(),
        StatusCode::BAD_REQUEST
    );
    let foreign = organization(&f.pool).await;
    assert_eq!(
        request(
            &f.app,
            "POST",
            &path(&foreign.to_string()),
            &f.token,
            json!({})
        )
        .await
        .status(),
        StatusCode::BAD_REQUEST
    );
    wrong["history_generation"] = json!(Uuid::new_v4());
    error(
        f.react(&wrong).await,
        StatusCode::CONFLICT,
        "history_generation_changed",
    )
    .await;
    assert_eq!(f.snapshot().await, before);
    assert_eq!(
        accepted(f.react(&intent(f.actor, "👍", true)).await)
            .await
            .operation_event_seq,
        Some(2)
    );
}

#[fukulow_test::test]
async fn reaction_deleted_denies_add_remove_before_emoji_and_limiter(pool: PgPool) {
    let f = Fixture::new(pool).await;
    assert_eq!(
        accepted(f.react(&intent(f.actor, "👍", true)).await)
            .await
            .operation_event_seq,
        Some(2)
    );
    f.tombstone().await;
    denied_both(
        &f,
        f.channel,
        f.message,
        f.actor,
        &f.token,
        StatusCode::CONFLICT,
        "message_deleted",
    )
    .await;
    let before = f.snapshot().await;
    error(
        f.react(&intent(f.actor, "unknown", true)).await,
        StatusCode::CONFLICT,
        "message_deleted",
    )
    .await;
    for _ in 0..19 {
        f.state
            .message_delivery
            .reaction_limiter
            .charge((f.org, f.actor))
            .unwrap();
    }
    error(
        f.react(&intent(f.actor, "👍", true)).await,
        StatusCode::CONFLICT,
        "message_deleted",
    )
    .await;
    assert_eq!(f.snapshot().await, before);
}

pub(super) async fn set_archived(f: &Fixture, archived: bool) {
    let response = request(
        &f.app,
        "PATCH",
        &format!("/api/v1/channels/{}", f.channel),
        &f.token,
        json!({"archived": archived}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
}

pub(super) async fn make_owner(f: &Fixture) {
    sqlx::query("UPDATE users SET role='owner' WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(f.actor)
        .execute(&f.pool)
        .await
        .unwrap();
}

#[fukulow_test::test]
async fn reaction_archive_denials_preserve_receipts_and_error_precedence(pool: PgPool) {
    let f = Fixture::new(pool).await;
    make_owner(&f).await;
    let add = intent(f.actor, "👍", true);
    assert_eq!(
        accepted(f.react(&add).await).await.operation_event_seq,
        Some(2)
    );
    let no_op = intent(f.actor, "👍", true);
    assert_eq!(
        accepted(f.react(&no_op).await).await.operation_event_seq,
        None
    );
    for _ in 0..18 {
        f.state
            .message_delivery
            .reaction_limiter
            .charge((f.org, f.actor))
            .unwrap();
    }
    set_archived(&f, true).await;
    denied_both(
        &f,
        f.channel,
        f.message,
        f.actor,
        &f.token,
        StatusCode::CONFLICT,
        "channel_archived",
    )
    .await;
    let before = f.snapshot().await;
    assert_eq!(
        accepted(f.react(&add).await).await.operation_event_seq,
        Some(2)
    );
    assert_eq!(
        accepted(f.react(&no_op).await).await.operation_event_seq,
        None
    );
    let mut conflict = add.clone();
    conflict["emoji"] = json!("unknown");
    error(
        f.react(&conflict).await,
        StatusCode::CONFLICT,
        "operation_conflict",
    )
    .await;
    error(
        f.react(&intent(f.actor, "unknown", true)).await,
        StatusCode::CONFLICT,
        "channel_archived",
    )
    .await;
    let events = request(
        &f.app,
        "GET",
        &format!("/api/v1/channels/{}/events?after_seq=1", f.channel),
        &f.token,
        Value::Null,
    )
    .await;
    assert_eq!(events.status(), StatusCode::OK);
    assert_eq!(body(events).await["events"][0]["kind"], "reaction");
    f.tombstone().await;
    error(
        f.react(&intent(f.actor, "👍", true)).await,
        StatusCode::CONFLICT,
        "channel_archived",
    )
    .await;
    assert_eq!(f.snapshot().await, before);
}
