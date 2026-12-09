use super::*;
use crate::channels::tests::body;

async fn startup(f: &Fixture, token: &str, channel: Option<Uuid>) -> Response {
    let mut path = format!("/api/v1/orgs/{}/startup", f.organization);
    if let Some(channel) = channel {
        path.push_str(&format!("?channel_id={channel}"));
    }
    request(&f.app, "GET", &path, token, Value::Null).await
}

async fn initial_timeline(
    f: &Fixture,
    token: &str,
    channel: Option<Uuid>,
    generation: Option<Uuid>,
) -> Response {
    let mut path = format!("/api/v1/orgs/{}/initial-timeline?", f.organization);
    if let Some(channel) = channel {
        path.push_str(&format!("channel_id={channel}&"));
    }
    if let Some(generation) = generation {
        path.push_str(&format!("history_generation={generation}"));
    }
    request(&f.app, "GET", &path, token, Value::Null).await
}

async fn initial_selection(f: &Fixture, token: &str) -> Value {
    let response = initial_timeline(f, token, None, None).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let snapshot = body(response).await;
    let id = &snapshot["timeline"]["channel_id"];
    if id.is_null() {
        assert_eq!(snapshot, json!({"timeline":null}));
    }
    id.clone()
}

async fn name_channel(pool: &PgPool, f: &Fixture, channel: Uuid, name: &str) {
    sqlx::query("UPDATE channels SET name=$3 WHERE organization_id=$1 AND id=$2")
        .bind(f.organization)
        .bind(channel)
        .bind(name)
        .execute(pool)
        .await
        .unwrap();
}

async fn assert_timeline_parity(
    f: &Fixture,
    token: &str,
    channel: Option<Uuid>,
    startup: &Value,
    header: Value,
    read_seq: &Value,
) {
    let generation =
        serde_json::from_value(startup["channel_list"]["history_generation"].clone()).unwrap();
    let response = initial_timeline(f, token, channel, Some(generation)).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let mut expected = startup["timeline"].clone();
    expected["channel"] = header;
    expected["read_seq"] = read_seq.clone();
    assert_eq!(body(response).await, json!({"timeline":expected}));
}

async fn assert_startup_error(response: Response, status: StatusCode, error: &str) {
    assert_eq!(response.status(), status);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let payload = body(response).await;
    assert!(payload.get("read_seq").is_none(), "{payload}");
    assert_eq!(payload, json!({"error":error}));
}

async fn assert_channel_denial(f: &Fixture, token: &str, channel: Uuid) {
    assert_startup_error(
        startup(f, token, Some(channel)).await,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    assert_startup_error(
        request(
            &f.app,
            "GET",
            &format!("/api/v1/channels/{channel}/timeline"),
            token,
            Value::Null,
        )
        .await,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    for generation in [None, Some(Uuid::new_v4())] {
        assert_startup_error(
            initial_timeline(f, token, Some(channel), generation).await,
            StatusCode::NOT_FOUND,
            "channel not found",
        )
        .await;
    }
}

#[fukulow_test::test]
async fn startup_matches_individual_reads(pool: PgPool) {
    let app_pool = crate::test_app_pool(pool.clone()).await;
    let f = fixture_with_app_pool(&pool, &app_pool).await;
    let (other, other_token) = member(&pool, f.organization).await;
    let main = send(&f, &other_token, f.channel, Uuid::new_v4(), "main").await;
    let topic = request(
        &f.app,
        "POST",
        &format!("/api/v1/channels/{}/messages", f.channel),
        &f.token,
        json!({"client_message_id":Uuid::new_v4(),"body":"Topic payload","topic_name":"Release"}),
    )
    .await;
    assert_eq!(topic.status(), StatusCode::CREATED);
    let hidden = channel(&pool, f.organization, other, true).await;
    let hidden_message = send(&f, &other_token, hidden, Uuid::new_v4(), "hidden").await;
    sqlx::query("UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2")
        .bind(f.organization)
        .bind(other)
        .execute(&pool)
        .await
        .unwrap();

    let response = startup(&f, &f.token, None).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let snapshot = body(response).await;
    let channels = request(&f.app, "GET", "/api/v1/channels", &f.token, Value::Null).await;
    let timeline = request(
        &f.app,
        "GET",
        &format!("/api/v1/channels/{}/timeline", f.channel),
        &f.token,
        Value::Null,
    )
    .await;
    let authors = request(
        &f.app,
        "POST",
        &format!("/api/v1/orgs/{}/message-authors", f.organization),
        &f.token,
        json!({"ids":[other, f.member, Uuid::new_v4()]}),
    )
    .await;
    for response in [&channels, &timeline, &authors] {
        assert_eq!(response.status(), StatusCode::OK);
    }
    assert_eq!(snapshot["channel_list"], body(channels).await);
    assert_eq!(
        snapshot["channel_list"]["channels"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(snapshot["timeline"]["channel_id"], json!(f.channel));
    let mut timeline = body(timeline).await;
    let timeline_authors = timeline.as_object_mut().unwrap().remove("authors");
    assert_eq!(snapshot["timeline"]["page"], timeline);
    assert_eq!(
        timeline_authors,
        Some(snapshot["timeline"]["authors"].clone())
    );
    assert_eq!(
        snapshot["timeline"]["page"]["items"][0]["message"],
        crate::test_support::with_empty_reactions(main)
    );
    assert_eq!(
        snapshot["timeline"]["page"]["items"][1]["topic"]["latest_message"],
        crate::test_support::with_empty_reactions(body(topic).await)
    );
    assert_eq!(snapshot["timeline"]["authors"], body(authors).await);
    assert!(
        snapshot["timeline"]["authors"]["identities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|author| author["id"] == json!(other) && author["deactivated"] == true)
    );
    assert!(
        !snapshot
            .to_string()
            .contains(hidden_message["id"].as_str().unwrap())
    );

    let channel = &snapshot["channel_list"]["channels"][0];
    let header = json!({"name":channel["name"], "kind":"channel", "archived":false});
    for selection in [None, Some(f.channel)] {
        assert_timeline_parity(
            &f,
            &f.token,
            selection,
            &snapshot,
            header.clone(),
            &channel["read_seq"],
        )
        .await;
    }
    for query in [
        "timeline=false".to_owned(),
        format!("timeline=false&channel_id={hidden}"),
    ] {
        let response = request(
            &f.app,
            "GET",
            &format!("/api/v1/orgs/{}/startup?{query}", f.organization),
            &f.token,
            Value::Null,
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(
            body(response).await,
            json!({"channel_list":snapshot["channel_list"], "timeline":null})
        );
    }
}

#[fukulow_test::test]
async fn initial_timeline_read_seq_matches_channel_list(pool: PgPool) {
    let app_pool = crate::test_app_pool(pool.clone()).await;
    let f = fixture_with_app_pool(&pool, &app_pool).await;
    let (_, sender) = member(&pool, f.organization).await;
    let first = send(&f, &sender, f.channel, Uuid::new_v4(), "first").await;
    let second = send(&f, &sender, f.channel, Uuid::new_v4(), "second").await;
    let assert_positions = async |read_seq: Value, unread: i64| {
        let response = request(
            &f.app,
            "GET",
            &format!("/api/v1/orgs/{}/startup?timeline=false", f.organization),
            &f.token,
            Value::Null,
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let list = body(response).await;
        let row = &list["channel_list"]["channels"][0];
        assert_eq!(row["id"], json!(f.channel));
        assert_eq!(row["read_seq"], read_seq);
        assert_eq!(row["main_unread_count"], unread);
        let generation =
            serde_json::from_value(list["channel_list"]["history_generation"].clone()).unwrap();
        for selection in [None, Some(f.channel)] {
            let response = initial_timeline(&f, &f.token, selection, Some(generation)).await;
            assert_eq!(response.status(), StatusCode::OK);
            let timeline = &body(response).await["timeline"];
            assert_eq!(timeline["channel_id"], row["id"]);
            assert_eq!(timeline["read_seq"], row["read_seq"]);
        }
    };

    assert_positions(json!(0), 2).await;
    let response = request(
        &f.app,
        "PUT",
        &format!("/api/v1/channels/{}/read", f.channel),
        &f.token,
        json!({"read_seq": first["created_seq"]}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body(response).await["read_seq"], first["created_seq"]);
    assert_positions(first["created_seq"].clone(), 1).await;

    for sql in [
        "UPDATE channel_read_positions SET membership_revision = membership_revision + 1 WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3",
        "DELETE FROM channel_read_positions WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3",
    ] {
        let written = sqlx::query(sql)
            .bind(f.organization)
            .bind(f.channel)
            .bind(f.member)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(written.rows_affected(), 1);
        assert_positions(second["created_seq"].clone(), 0).await;
    }
}

#[fukulow_test::test]
async fn startup_empty_selection(pool: PgPool) {
    let f = fixture(&pool).await;
    let org = organization(&pool).await;
    let (_, viewer) = member(&pool, org).await;
    let response = request(
        &f.app,
        "GET",
        &format!("/api/v1/orgs/{org}/startup"),
        &viewer,
        Value::Null,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let snapshot = body(response).await;
    assert_eq!(snapshot["channel_list"]["channels"], json!([]));
    assert!(snapshot["timeline"].is_null());
    let response = request(
        &f.app,
        "GET",
        &format!("/api/v1/orgs/{org}/initial-timeline"),
        &viewer,
        Value::Null,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body(response).await, json!({"timeline":null}));
}

#[fukulow_test::test]
async fn initial_timeline_default_uses_visible_active_channel_order(pool: PgPool) {
    let f = fixture(&pool).await;
    let (peer, token) = member(&pool, f.organization).await;
    let hidden = channel(&pool, f.organization, f.member, true).await;
    let archived = channel(&pool, f.organization, peer, false).await;
    let preferred = channel(&pool, f.organization, peer, false).await;
    let dm = open_dm(&f, peer).await;
    for (id, name) in [
        (hidden, "A hidden"),
        (archived, "B archived"),
        (f.channel, "Z public"),
        (preferred, "c public"),
    ] {
        name_channel(&pool, &f, id, name).await;
    }
    let message = post(&f, archived).await;
    sqlx::query("UPDATE channels SET archived_at=now() WHERE organization_id=$1 AND id=$2")
        .bind(f.organization)
        .bind(archived)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(initial_selection(&f, &token).await, json!(preferred));

    let response = startup(&f, &token, Some(archived)).await;
    assert_eq!(response.status(), StatusCode::OK);
    let snapshot = body(response).await;
    assert_eq!(
        snapshot["timeline"]["page"]["items"][0]["message"],
        crate::test_support::with_empty_reactions(message)
    );
    assert_eq!(
        snapshot["timeline"]["authors"]["identities"][0]["id"],
        json!(f.member)
    );
    assert_timeline_parity(
        &f,
        &token,
        Some(archived),
        &snapshot,
        json!({"name":"B archived", "kind":"channel", "archived":true}),
        &json!(0),
    )
    .await;

    sqlx::query("UPDATE channels SET archived_at=now() WHERE organization_id=$1 AND id=ANY($2)")
        .bind(f.organization)
        .bind([f.channel, preferred])
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(initial_selection(&f, &token).await, Value::Null);
    assert_eq!(
        initial_timeline(&f, &token, Some(dm), None).await.status(),
        StatusCode::OK
    );
}

#[fukulow_test::test]
async fn initial_timeline_rejects_stale_history_generation(pool: PgPool) {
    let f = fixture(&pool).await;
    let snapshot = body(startup(&f, &f.token, None).await).await;
    let old =
        serde_json::from_value(snapshot["channel_list"]["history_generation"].clone()).unwrap();
    crate::auth::history::rotate(&pool, Some(f.organization))
        .await
        .unwrap();
    for selection in [None, Some(f.channel)] {
        assert_startup_error(
            initial_timeline(&f, &f.token, selection, Some(old)).await,
            StatusCode::CONFLICT,
            "history_generation_changed",
        )
        .await;
    }
    sqlx::query("UPDATE channels SET archived_at=now() WHERE organization_id=$1 AND id=$2")
        .bind(f.organization)
        .bind(f.channel)
        .execute(&pool)
        .await
        .unwrap();
    assert_startup_error(
        initial_timeline(&f, &f.token, None, Some(old)).await,
        StatusCode::CONFLICT,
        "history_generation_changed",
    )
    .await;
}

#[fukulow_test::test]
async fn startup_denies_private_nonmember(pool: PgPool) {
    let f = fixture(&pool).await;
    let private = channel(&pool, f.organization, f.member, true).await;
    name_channel(&pool, &f, private, "A private Channel").await;
    let (_, viewer) = member(&pool, f.organization).await;
    let secret = post(&f, private).await;
    assert_channel_denial(&f, &viewer, private).await;
    assert_eq!(initial_selection(&f, &viewer).await, json!(f.channel));
    assert_eq!(initial_selection(&f, &f.token).await, json!(private));
    let control = startup(&f, &f.token, Some(private)).await;
    assert_eq!(control.status(), StatusCode::OK);
    assert_eq!(
        body(control).await["timeline"]["page"]["items"][0]["message"],
        crate::test_support::with_empty_reactions(secret)
    );
}

#[fukulow_test::test]
async fn startup_denies_revoked_private_grant(pool: PgPool) {
    let f = fixture(&pool).await;
    let (viewer, token) = member(&pool, f.organization).await;
    let private = channel(&pool, f.organization, viewer, true).await;
    name_channel(&pool, &f, private, "A revoked Channel").await;
    let list = request(
        &f.app,
        "GET",
        &format!("/api/v1/orgs/{}/startup?timeline=false", f.organization),
        &token,
        Value::Null,
    )
    .await;
    assert_eq!(list.status(), StatusCode::OK);
    let list = body(list).await;
    assert_eq!(list["channel_list"]["channels"][0]["id"], json!(private));
    let generation: Uuid =
        serde_json::from_value(list["channel_list"]["history_generation"].clone()).unwrap();
    assert_eq!(
        startup(&f, &token, Some(private)).await.status(),
        StatusCode::OK
    );
    assert_eq!(initial_selection(&f, &token).await, json!(private));
    let removed = sqlx::query(
        "DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3",
    )
    .bind(f.organization)
    .bind(private)
    .bind(viewer)
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(removed.rows_affected(), 1);
    assert_channel_denial(&f, &token, private).await;
    assert_startup_error(
        initial_timeline(&f, &token, Some(private), Some(generation)).await,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    assert_eq!(initial_selection(&f, &token).await, json!(f.channel));
}

#[fukulow_test::test]
async fn startup_denies_stale_private_grant_after_reactivation(pool: PgPool) {
    let f = fixture(&pool).await;
    let (viewer, token) = member(&pool, f.organization).await;
    let private = channel(&pool, f.organization, viewer, true).await;
    name_channel(&pool, &f, private, "A stale Channel").await;
    assert_eq!(
        startup(&f, &token, Some(private)).await.status(),
        StatusCode::OK
    );
    assert_eq!(initial_selection(&f, &token).await, json!(private));
    for deactivate in [true, false] {
        sqlx::query("UPDATE users SET deactivated_at=CASE WHEN $3 THEN now() END WHERE organization_id=$1 AND id=$2")
            .bind(f.organization)
            .bind(viewer)
            .bind(deactivate)
            .execute(&pool)
            .await
            .unwrap();
    }
    assert_channel_denial(&f, &token, private).await;
    assert_eq!(initial_selection(&f, &token).await, json!(f.channel));
    assert_eq!(
        startup(&f, &token, Some(f.channel)).await.status(),
        StatusCode::OK
    );
}

#[fukulow_test::test]
async fn startup_denies_ungranted_guest(pool: PgPool) {
    let f = fixture(&pool).await;
    let (guest, token) = member(&pool, f.organization).await;
    sqlx::query("UPDATE users SET role='guest' WHERE organization_id=$1 AND id=$2")
        .bind(f.organization)
        .bind(guest)
        .execute(&pool)
        .await
        .unwrap();
    assert_channel_denial(&f, &token, f.channel).await;
    assert_eq!(initial_selection(&f, &token).await, Value::Null);
    sqlx::query(
        "INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)",
    )
    .bind(f.organization)
    .bind(f.channel)
    .bind(guest)
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(
        startup(&f, &token, Some(f.channel)).await.status(),
        StatusCode::OK
    );
    assert_eq!(initial_selection(&f, &token).await, json!(f.channel));
}

async fn open_dm(f: &Fixture, peer: Uuid) -> Uuid {
    let opened = request(
        &f.app,
        "POST",
        &format!("/api/v1/orgs/{}/dms", f.organization),
        &f.token,
        json!({"member_id":peer}),
    )
    .await;
    assert_eq!(opened.status(), StatusCode::CREATED);
    serde_json::from_value(body(opened).await["id"].clone()).unwrap()
}

#[fukulow_test::test]
async fn startup_denies_dm_nonparticipant(pool: PgPool) {
    let f = fixture(&pool).await;
    let (peer, peer_token) = member(&pool, f.organization).await;
    let (_, viewer) = member(&pool, f.organization).await;
    let dm = open_dm(&f, peer).await;
    let message = post(&f, dm).await;
    assert_channel_denial(&f, &viewer, dm).await;
    assert_eq!(initial_selection(&f, &viewer).await, json!(f.channel));
    let control = startup(&f, &peer_token, Some(dm)).await;
    assert_eq!(control.status(), StatusCode::OK);
    let snapshot = body(control).await;
    assert_eq!(
        snapshot["timeline"]["page"]["items"][0]["message"],
        crate::test_support::with_empty_reactions(message)
    );
    assert_eq!(snapshot["timeline"]["authors"]["identities"], json!([]));
    let response = request(
        &f.app,
        "GET",
        &format!("/api/v1/orgs/{}/dms", f.organization),
        &peer_token,
        Value::Null,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let list = body(response).await;
    let row = &list["dms"][0];
    assert_eq!(row["id"], json!(dm));
    assert_eq!(row["read_seq"], 0);
    assert_eq!(row["main_unread_count"], 1);
    assert_timeline_parity(
        &f,
        &peer_token,
        Some(dm),
        &snapshot,
        json!({"name":null, "kind":"dm", "archived":false}),
        &row["read_seq"],
    )
    .await;
}

#[fukulow_test::test]
async fn startup_denies_lapsed_dm_grant(pool: PgPool) {
    let f = fixture(&pool).await;
    let (peer, token) = member(&pool, f.organization).await;
    let dm = open_dm(&f, peer).await;
    assert_eq!(startup(&f, &token, Some(dm)).await.status(), StatusCode::OK);
    for deactivate in [true, false] {
        sqlx::query("UPDATE users SET deactivated_at=CASE WHEN $3 THEN now() END WHERE organization_id=$1 AND id=$2")
            .bind(f.organization).bind(peer).bind(deactivate).execute(&pool).await.unwrap();
    }
    assert_channel_denial(&f, &token, dm).await;
    assert_eq!(initial_selection(&f, &token).await, json!(f.channel));
    assert_eq!(
        startup(&f, &f.token, Some(dm)).await.status(),
        StatusCode::OK
    );
}

#[fukulow_test::test]
async fn startup_denies_other_organization(pool: PgPool) {
    let f = fixture(&pool).await;
    let foreign = organization(&pool).await;
    let (other, token) = member(&pool, foreign).await;
    let foreign_channel = channel(&pool, foreign, other, false).await;
    assert_auth_denial(
        &f,
        &token,
        StatusCode::NOT_FOUND,
        "organization_unavailable",
    )
    .await;
    assert_eq!(initial_selection(&f, &f.token).await, json!(f.channel));
    assert_channel_denial(&f, &f.token, foreign_channel).await;
    assert_channel_denial(&f, &f.token, Uuid::new_v4()).await;
    assert_eq!(
        startup(&f, &f.token, Some(f.channel)).await.status(),
        StatusCode::OK
    );
}

#[fukulow_test::test]
async fn startup_denies_lost_membership(pool: PgPool) {
    let f = fixture(&pool).await;
    let (viewer, token) = member(&pool, f.organization).await;
    assert_eq!(
        startup(&f, &token, Some(f.channel)).await.status(),
        StatusCode::OK
    );
    sqlx::query("UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2")
        .bind(f.organization)
        .bind(viewer)
        .execute(&pool)
        .await
        .unwrap();
    assert_startup_error(
        startup(&f, &token, Some(f.channel)).await,
        StatusCode::NOT_FOUND,
        "organization_unavailable",
    )
    .await;
    assert_auth_denial(
        &f,
        &token,
        StatusCode::NOT_FOUND,
        "organization_unavailable",
    )
    .await;
}

#[fukulow_test::test]
async fn startup_denies_ended_session(pool: PgPool) {
    let f = fixture(&pool).await;
    let (_, token) = member(&pool, f.organization).await;
    assert_eq!(startup(&f, &token, None).await.status(), StatusCode::OK);
    let ended = request(&f.app, "DELETE", "/api/v1/session", &token, Value::Null).await;
    assert_eq!(ended.status(), StatusCode::NO_CONTENT);
    assert_auth_denial(&f, &token, StatusCode::UNAUTHORIZED, "invalid credentials").await;
    assert_eq!(startup(&f, &f.token, None).await.status(), StatusCode::OK);
}

async fn assert_auth_denial(f: &Fixture, token: &str, status: StatusCode, error: &str) {
    for query in ["", "?timeline=false"] {
        let path = format!("/api/v1/orgs/{}/startup{query}", f.organization);
        let response = request(&f.app, "GET", &path, token, Value::Null).await;
        assert_startup_error(response, status, error).await;
    }
    for selection in [None, Some(f.channel)] {
        assert_startup_error(
            initial_timeline(f, token, selection, None).await,
            status,
            error,
        )
        .await;
    }
}

#[fukulow_test::test]
async fn startup_watermark_replays_later_message(pool: PgPool) {
    let f = fixture(&pool).await;
    let first = post(&f, f.channel).await;
    let response = startup(&f, &f.token, None).await;
    assert_eq!(response.status(), StatusCode::OK);
    let snapshot = body(response).await;
    let page = &snapshot["timeline"]["page"];
    assert_eq!(
        page["items"][0]["message"],
        crate::test_support::with_empty_reactions(first.clone())
    );
    assert_eq!(page["as_of_seq"], first["created_seq"]);
    let response = initial_timeline(&f, &f.token, None, None).await;
    assert_eq!(response.status(), StatusCode::OK);
    let standalone = body(response).await;
    assert_eq!(standalone["timeline"]["page"], *page);
    let page = &standalone["timeline"]["page"];

    let second = send(&f, &f.token, f.channel, Uuid::new_v4(), "after snapshot").await;
    let mut client = f.server.connect(&f.token).await;
    control(
        &mut client,
        ClientMessage::Subscribe {
            history_generation: Some(
                serde_json::from_value(page["history_generation"].clone()).unwrap(),
            ),
            channel_id: f.channel,
            after_seq: page["as_of_seq"].as_i64().unwrap(),
        },
    )
    .await
    .unwrap();
    assert_eq!(
        event(&mut client).await,
        json!({"type":"message","kind":"create","seq":second["created_seq"],"message":second})
    );
    ready(
        &mut client,
        f.channel,
        second["created_seq"].as_i64().unwrap(),
    )
    .await;
}
