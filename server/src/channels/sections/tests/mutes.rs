use super::*;

pub(super) fn mute_path(channel: Uuid) -> String {
    format!("/me/channel-mutes/{channel}")
}

pub(super) async fn mute_as(f: &Fixture, method: &str, channel: Uuid, token: &str) -> Response {
    raw(
        &f.app,
        method,
        &path(f.owner.org, &mute_path(channel)),
        token,
        None,
        String::new(),
    )
    .await
}

pub(super) async fn layout_as(f: &Fixture, token: &str) -> Value {
    expected(
        send(
            &f.app,
            "GET",
            &path(f.owner.org, SECTIONS),
            token,
            Value::Null,
        )
        .await,
        StatusCode::OK,
    )
    .await
}

pub(super) async fn grant(f: &Fixture, channel: Uuid, member: Uuid) {
    expected(
        f.send(
            "POST",
            &format!("/channels/{channel}/members"),
            json!({"member_id":member}),
        )
        .await,
        StatusCode::NO_CONTENT,
    )
    .await;
}

async fn toggle(f: &Fixture, channel: Uuid, token: &str) {
    for method in ["PUT", "DELETE"] {
        expected(
            mute_as(f, method, channel, token).await,
            StatusCode::NO_CONTENT,
        )
        .await;
    }
}

pub(super) async fn stored(f: &Fixture, member: Uuid) -> Vec<Uuid> {
    sqlx::query_scalar("SELECT channel_id FROM channel_mutes WHERE organization_id=$1 AND member_id=$2 ORDER BY channel_id")
        .bind(f.owner.org)
        .bind(member)
        .fetch_all(&f.pools.admin)
        .await
        .unwrap()
}

pub(super) async fn dm(f: &Fixture) -> Uuid {
    let peer = Uuid::new_v4();
    member(&f.pools.admin, f.owner.org, peer, "member").await;
    let response = f.send("POST", "/dms", json!({"member_id":peer})).await;
    let status = response.status();
    assert!(status.is_success());
    serde_json::from_value(expected(response, status).await["id"].clone()).unwrap()
}

#[fukulow_test::test]
async fn mute_grant_denials(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let private = f.channel("Private", "private").await;
    let public = f.channel("Public", "public").await;
    for (role, channel) in [
        ("owner", private),
        ("admin", private),
        ("member", private),
        ("guest", private),
        ("guest", public),
    ] {
        let id = Uuid::new_v4();
        let token = member(&f.pools.admin, f.owner.org, id, role).await;
        for method in ["PUT", "DELETE"] {
            denied(
                mute_as(&f, method, channel, &token).await,
                StatusCode::NOT_FOUND,
                "channel not found",
            )
            .await;
        }
        assert!(stored(&f, id).await.is_empty());
        assert_eq!(layout_as(&f, &token).await["generation"], "0");
        grant(&f, channel, id).await;
        toggle(&f, channel, &token).await;
        assert_eq!(layout_as(&f, &token).await["generation"], "2");
    }
}

#[fukulow_test::test]
async fn mute_error_order(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let public = f.channel("Public", "public").await;
    let archive = f.channel("Archived", "private").await;
    let dm = dm(&f).await;
    let stranger_id = Uuid::new_v4();
    let stranger = member(&f.pools.admin, f.owner.org, stranger_id, "admin").await;
    let foreign_org = organization(&f.pools.admin).await;
    let foreign_token = member(&f.pools.admin, foreign_org, Uuid::new_v4(), "owner").await;
    let foreign = f.channel_as(&foreign_token, "Foreign", "public").await;
    expected(
        f.send(
            "PATCH",
            &format!("/channels/{archive}"),
            json!({"archived":true}),
        )
        .await,
        StatusCode::NO_CONTENT,
    )
    .await;

    for method in ["PUT", "DELETE"] {
        let invalid = "/me/channel-mutes/bad?member_id=bad";
        for (org, token, target, status, error) in [
            (
                "bad".to_owned(),
                "",
                invalid,
                StatusCode::UNAUTHORIZED,
                "invalid credentials",
            ),
            (
                "bad".to_owned(),
                &f.token,
                invalid,
                StatusCode::BAD_REQUEST,
                "invalid input",
            ),
            (
                foreign_org.to_string(),
                &f.token,
                invalid,
                StatusCode::NOT_FOUND,
                "organization_unavailable",
            ),
            (
                f.owner.org.to_string(),
                &f.token,
                invalid,
                StatusCode::BAD_REQUEST,
                "invalid input",
            ),
            (
                f.owner.org.to_string(),
                &f.token,
                "/me/channel-mutes/bad",
                StatusCode::BAD_REQUEST,
                "invalid input",
            ),
        ] {
            let uri = format!("/api/v1/orgs/{org}{target}");
            denied(
                raw(&f.app, method, &uri, token, None, String::new()).await,
                status,
                error,
            )
            .await;
        }
        let uri = path(f.owner.org, &mute_path(public));
        for (target, body) in [(format!("{uri}?member_id={stranger_id}"), ""), (uri, "{}")] {
            denied(
                raw(&f.app, method, &target, &f.token, None, body.into()).await,
                StatusCode::BAD_REQUEST,
                "invalid input",
            )
            .await;
        }
        for (channel, token, status, error) in [
            (
                Uuid::new_v4(),
                f.token.as_str(),
                StatusCode::NOT_FOUND,
                "channel not found",
            ),
            (
                foreign,
                &f.token,
                StatusCode::NOT_FOUND,
                "channel not found",
            ),
            (dm, &stranger, StatusCode::NOT_FOUND, "channel not found"),
            (dm, &f.token, StatusCode::BAD_REQUEST, "dm_channel_fixed"),
            (
                archive,
                &stranger,
                StatusCode::NOT_FOUND,
                "channel not found",
            ),
            (archive, &f.token, StatusCode::CONFLICT, "channel_archived"),
        ] {
            denied(mute_as(&f, method, channel, token).await, status, error).await;
        }
    }
    assert!(stored(&f, f.owner.member).await.is_empty());
    assert!(stored(&f, stranger_id).await.is_empty());
    assert_eq!(f.get(SECTIONS).await["generation"], "0");
    toggle(&f, public, &f.token).await;
    toggle(&f, public, &stranger).await;

    for method in ["PUT", "DELETE"] {
        expected(
            raw(
                &f.app,
                method,
                &path(foreign_org, &mute_path(foreign)),
                &foreign_token,
                None,
                String::new(),
            )
            .await,
            StatusCode::NO_CONTENT,
        )
        .await;
    }
    expected(
        f.send(
            "PATCH",
            &format!("/channels/{archive}"),
            json!({"archived":false}),
        )
        .await,
        StatusCode::NO_CONTENT,
    )
    .await;
    toggle(&f, archive, &f.token).await;
}

#[fukulow_test::test]
async fn mute_owner_isolation(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let channel = f.channel("Public", "public").await;
    expected(
        mute_as(&f, "PUT", channel, &f.token).await,
        StatusCode::NO_CONTENT,
    )
    .await;
    for role in ["member", "owner", "admin"] {
        let token = member(&f.pools.admin, f.owner.org, Uuid::new_v4(), role).await;
        let before = layout_as(&f, &token).await;
        assert_eq!(before["other_channel_ids"], json!([channel]));
        assert_eq!(before["muted_channel_ids"], json!([]));
        expected(
            mute_as(&f, "DELETE", channel, &token).await,
            StatusCode::NO_CONTENT,
        )
        .await;
        assert_eq!(layout_as(&f, &token).await, before);
        assert_eq!(f.get(SECTIONS).await["muted_channel_ids"], json!([channel]));
        toggle(&f, channel, &token).await;
        assert_eq!(f.get(SECTIONS).await["generation"], "1");
    }
}

#[fukulow_test::test]
async fn mute_membership_denials(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let channel = f.channel("Public", "public").await;
    let id = Uuid::new_v4();
    let token = member(&f.pools.admin, f.owner.org, id, "member").await;
    let stale = Owner {
        member: id,
        ..f.owner
    };
    expected(
        mute_as(&f, "PUT", channel, &token).await,
        StatusCode::NO_CONTENT,
    )
    .await;
    auth::set_member_active_for_test(&f.pools.admin, f.owner.org, id, false).await;
    for method in ["PUT", "DELETE"] {
        denied(
            mute_as(&f, method, channel, &token).await,
            StatusCode::NOT_FOUND,
            "organization_unavailable",
        )
        .await;
    }
    assert_eq!(stored(&f, id).await, [channel]);
    auth::set_member_active_for_test(&f.pools.admin, f.owner.org, id, true).await;
    for handler in [
        write::mute(
            State(f.state.clone()),
            Extension(activity::Activity::default()),
            stale,
            TargetId(channel),
            Body::empty(),
        )
        .await,
        write::unmute(
            State(f.state.clone()),
            Extension(activity::Activity::default()),
            stale,
            TargetId(channel),
            Body::empty(),
        )
        .await,
    ] {
        denied(
            handler.err().unwrap().into_response(),
            StatusCode::NOT_FOUND,
            "organization_unavailable",
        )
        .await;
    }
    assert_eq!(layout_as(&f, &token).await["generation"], "1");
    expected(
        mute_as(&f, "DELETE", channel, &token).await,
        StatusCode::NO_CONTENT,
    )
    .await;
    expected(
        mute_as(&f, "PUT", channel, &token).await,
        StatusCode::NO_CONTENT,
    )
    .await;
    assert_eq!(layout_as(&f, &token).await["generation"], "3");
}

#[fukulow_test::test]
async fn mute_visibility_on_loss_and_archive(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let channel = f.channel("Private", "private").await;
    let id = Uuid::new_v4();
    let token = member(&f.pools.admin, f.owner.org, id, "guest").await;
    grant(&f, channel, id).await;
    let before = layout_as(&f, &token).await;
    expected(
        mute_as(&f, "PUT", channel, &token).await,
        StatusCode::NO_CONTENT,
    )
    .await;
    let muted = layout_as(&f, &token).await;
    assert_eq!(muted["muted_channel_ids"], json!([channel]));
    assert_eq!(muted["other_channel_ids"], before["other_channel_ids"]);
    assert_eq!(muted["generation"], "1");
    expected(
        f.send(
            "DELETE",
            &format!("/channels/{channel}/members/{id}"),
            Value::Null,
        )
        .await,
        StatusCode::NO_CONTENT,
    )
    .await;
    let hidden = layout_as(&f, &token).await;
    assert_eq!(
        hidden,
        json!({"generation":"1","sections":[],"other_channel_ids":[],"muted_channel_ids":[]})
    );
    assert_eq!(stored(&f, id).await, [channel]);
    denied(
        mute_as(&f, "DELETE", channel, &token).await,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    grant(&f, channel, id).await;
    assert_eq!(layout_as(&f, &token).await, muted);
    for archived in [true, false] {
        expected(
            f.send(
                "PATCH",
                &format!("/channels/{channel}"),
                json!({"archived":archived}),
            )
            .await,
            StatusCode::NO_CONTENT,
        )
        .await;
        assert_eq!(
            layout_as(&f, &token).await,
            if archived { &hidden } else { &muted }.clone()
        );
        assert_eq!(stored(&f, id).await, [channel]);
    }
}

#[fukulow_test::test]
async fn mute_storage_constraints(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let channel = f.channel("Public", "public").await;
    let other_channel = f.channel("Other", "public").await;
    let dm = dm(&f).await;
    let foreign_org = organization(&f.pools.admin).await;
    let foreign_member = Uuid::new_v4();
    let foreign_token = member(&f.pools.admin, foreign_org, foreign_member, "owner").await;
    let foreign_channel = f.channel_as(&foreign_token, "Foreign", "public").await;
    let insert = async |member, channel| {
        sqlx::query(
            "INSERT INTO channel_mutes (organization_id,member_id,channel_id) VALUES ($1,$2,$3)",
        )
        .bind(f.owner.org)
        .bind(member)
        .bind(channel)
        .execute(&f.pools.admin)
        .await
    };
    for (member, channel, code) in [
        (foreign_member, channel, "23503"),
        (f.owner.member, foreign_channel, "23503"),
        (f.owner.member, dm, "23514"),
    ] {
        let error = insert(member, channel).await.unwrap_err();
        assert_eq!(
            error.as_database_error().unwrap().code().as_deref(),
            Some(code)
        );
    }
    insert(f.owner.member, channel).await.unwrap();
    let update = async |next| {
        sqlx::query(
            "UPDATE channel_mutes SET channel_id=$1 WHERE organization_id=$2 AND channel_id=$3",
        )
        .bind(next)
        .bind(f.owner.org)
        .bind(channel)
        .execute(&f.pools.admin)
        .await
    };
    let error = update(dm).await.unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("23514")
    );
    assert_eq!(update(other_channel).await.unwrap().rows_affected(), 1);
    let error = sqlx::query("DELETE FROM channels WHERE organization_id=$1 AND id=$2")
        .bind(f.owner.org)
        .bind(other_channel)
        .execute(&f.pools.admin)
        .await
        .unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("23503")
    );
    assert_eq!(stored(&f, f.owner.member).await, [other_channel]);
}
