use super::*;

fn delete_app(f: &Fixture) -> Router {
    crate::app(
        f.state.clone(),
        crate::ServeOptions {
            delete_writes: true,
            ..Default::default()
        },
    )
}

async fn delete_message(
    app: &Router,
    token: &str,
    channel: Uuid,
    message: &Value,
    key: Uuid,
) -> axum::response::Response {
    let id = message["id"].as_str().unwrap();
    request(
        app,
        "POST",
        &format!("/api/v1/channels/{channel}/messages/{id}/delete"),
        token,
        json!({"operation_id":key,"expected_version":message["version"]}),
    )
    .await
}

#[fukulow_test::test]
async fn edit_and_delete_gap_fill_and_replay_respect_private_and_foreign_channel_denials(
    pool: PgPool,
) {
    let f = fixture(&pool).await;
    let private = channel(&pool, f.organization, f.member, true).await;
    let (_, nonmember) = member(&pool, f.organization).await;
    let other_org = organization(&pool).await;
    let (_, outsider) = member(&pool, other_org).await;
    let mut allowed = f.server.connect(&f.token).await;
    subscribe(&mut allowed, private, 0).await;
    ready(&mut allowed, private, 0).await;
    let mut denied_sockets = Vec::new();
    for token in [&nonmember, &outsider] {
        let mut socket = f.server.connect(token).await;
        subscribe(&mut socket, private, 0).await;
        denied(&mut socket, private).await;
        denied_sockets.push(socket);
    }
    let first = post(&f, private).await;
    assert_eq!(event(&mut allowed).await["message"], first);

    let id: Uuid = serde_json::from_value(first["id"].clone()).unwrap();
    let mut tx = pool.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO channel_log (organization_id,channel_id,event_seq,kind,message_id,sender,operation_id)
         VALUES ($1,$2,2,'edit',$3,$4,gen_random_uuid()), ($1,$2,3,'delete',$3,$4,gen_random_uuid())",
    ).bind(f.organization).bind(private).bind(id).bind(f.member).execute(&mut *tx).await.unwrap();
    sqlx::query("UPDATE messages SET deleted=true,version=3 WHERE organization_id=$1 AND id=$2")
        .bind(f.organization)
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE channel_message_sequences SET seq=3,mutation_seq=3 WHERE organization_id=$1 AND channel_id=$2")
        .bind(f.organization).bind(private).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();

    // The next send exposes a gap in the process-local publication cursor.
    let next = post(&f, private).await;
    let edit = event(&mut allowed).await;
    let delete = event(&mut allowed).await;
    assert_eq!(
        (edit["seq"].as_i64(), edit["kind"].as_str()),
        (Some(2), Some("edit"))
    );
    assert_eq!(
        (delete["seq"].as_i64(), delete["kind"].as_str()),
        (Some(3), Some("delete"))
    );
    assert_eq!(edit["message"], delete["message"]);
    assert_eq!(delete["message"]["id"], json!(id));
    assert_eq!(delete["message"]["deleted"], true);
    for field in ["body", "mentions", "edited_at"] {
        assert!(delete["message"].get(field).is_none());
    }
    assert_eq!(event(&mut allowed).await["message"], next);
    f.state.message_delivery.flush().await;
    for socket in &mut denied_sockets {
        silent(socket).await;
        subscribe(socket, private, 1).await;
        denied(socket, private).await;
    }
    let mut replay = f.server.connect(&f.token).await;
    subscribe(&mut replay, private, 1).await;
    assert_eq!(event(&mut replay).await, edit);
    assert_eq!(event(&mut replay).await, delete);
    assert_eq!(event(&mut replay).await["message"], next);
    ready(&mut replay, private, 4).await;
}

#[fukulow_test::test]
async fn delete_delivers_tombstones_and_unwatched_activity_only_with_current_access(pool: PgPool) {
    let f = fixture(&pool).await;
    sqlx::query("UPDATE users SET role='owner' WHERE organization_id=$1 AND id=$2")
        .bind(f.organization)
        .bind(f.member)
        .execute(&pool)
        .await
        .unwrap();
    let private = channel(&pool, f.organization, f.member, true).await;
    let (reader, token) = member(&pool, f.organization).await;
    sqlx::query(
        "INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)",
    )
    .bind(f.organization)
    .bind(private)
    .bind(reader)
    .execute(&pool)
    .await
    .unwrap();
    let app = delete_app(&f);
    let server = Server::start(app.clone()).await;
    let mut owner = server.connect(&f.token).await;
    let mut owner_unwatched = server.connect(&f.token).await;
    let mut watched = server.connect(&token).await;
    let mut unwatched = server.connect(&token).await;
    subscribe(&mut owner, private, 0).await;
    subscribe(&mut watched, private, 0).await;
    ready(&mut owner, private, 0).await;
    ready(&mut watched, private, 0).await;
    let activity = &f.state.message_delivery.channel_access.activity;
    assert_eq!(
        super::activity::collect(activity, &mut owner_unwatched).await,
        [json!({"type":"activity_ready"})]
    );
    let first = post(&f, private).await;
    assert_eq!(event(&mut owner).await["message"], first);
    assert_eq!(event(&mut watched).await["message"], first);
    let _ = super::activity::collect(activity, &mut unwatched).await;
    assert!(
        super::activity::collect(activity, &mut owner_unwatched)
            .await
            .is_empty()
    );
    let response = delete_message(&app, &f.token, private, &first, Uuid::new_v4()).await;
    assert_eq!(response.status(), StatusCode::OK);
    let live = event(&mut watched).await;
    assert_eq!(live["kind"], "delete");
    assert_eq!(live["seq"], 2);
    assert_eq!(live["message"]["deleted"], true);
    assert!(live["message"].get("body").is_none());
    assert_eq!(event(&mut owner).await, live);
    for socket in [&mut unwatched, &mut owner_unwatched] {
        assert_eq!(
            super::activity::collect(activity, socket).await,
            [json!({"type":"channel_activity","channel_id":private,"seq":2})]
        );
    }

    let second = post(&f, private).await;
    event(&mut owner).await;
    event(&mut watched).await;
    let _ = super::activity::collect(activity, &mut unwatched).await;
    let grant = format!("/api/v1/channels/{private}/members/{reader}");
    assert_eq!(
        request(&app, "DELETE", &grant, &f.token, Value::Null)
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    super::access_loss::access_lost(&mut watched, private).await;
    let _ = super::activity::collect(activity, &mut unwatched).await;
    let response = delete_message(&app, &f.token, private, &second, Uuid::new_v4()).await;
    assert_eq!(response.status(), StatusCode::OK);
    let live = event(&mut owner).await;
    assert_eq!(live["seq"], 4);
    assert_eq!(live["kind"], "delete");
    f.state.message_delivery.flush().await;
    assert!(
        super::activity::collect(activity, &mut unwatched)
            .await
            .is_empty()
    );
    subscribe(&mut watched, private, 3).await;
    denied(&mut watched, private).await; // A leaked live frame would appear before denial.
    let mut replay = server.connect(&f.token).await;
    subscribe(&mut replay, private, 3).await;
    assert_eq!(event(&mut replay).await, live);
    ready(&mut replay, private, 4).await;
}

#[fukulow_test::test]
async fn dm_delete_notifies_unwatched_sender_and_peer_but_never_nonparticipants(pool: PgPool) {
    let f = fixture(&pool).await;
    let (peer, peer_token) = member(&pool, f.organization).await;
    let app = delete_app(&f);
    let dm = open_dm(&f, &app, peer).await;
    let (_, outsider) = member(&pool, f.organization).await;
    let mut sender = f.server.connect(&f.token).await;
    let mut peer_idle = f.server.connect(&peer_token).await;
    let mut peer_live = f.server.connect(&peer_token).await;
    let mut denied_socket = f.server.connect(&outsider).await;
    let root = post(&f, dm).await;
    subscribe(&mut peer_live, dm, 1).await;
    ready(&mut peer_live, dm, 1).await;
    subscribe(&mut denied_socket, dm, 1).await;
    denied(&mut denied_socket, dm).await;
    let activity = &f.state.message_delivery.channel_access.activity;
    for socket in [&mut sender, &mut peer_idle, &mut denied_socket] {
        super::activity::collect(activity, socket).await;
    }

    assert_eq!(
        delete_message(&app, &f.token, dm, &root, Uuid::new_v4())
            .await
            .status(),
        StatusCode::OK
    );
    let live = event(&mut peer_live).await;
    assert_eq!(live["kind"], "delete");
    assert_eq!(live["message"]["id"], root["id"]);
    for socket in [&mut sender, &mut peer_idle] {
        assert_eq!(
            super::activity::collect(activity, socket).await,
            [json!({"type":"channel_activity","channel_id":dm,"seq":2})]
        );
    }
    assert!(
        super::activity::collect(activity, &mut denied_socket)
            .await
            .is_empty()
    );
    subscribe(&mut denied_socket, dm, 1).await;
    denied(&mut denied_socket, dm).await;
    subscribe(&mut peer_idle, dm, 1).await;
    assert_eq!(event(&mut peer_idle).await, live);
    ready(&mut peer_idle, dm, 2).await;
}

async fn open_dm(f: &Fixture, app: &Router, peer: Uuid) -> Uuid {
    let response = request(
        app,
        "POST",
        &format!("/api/v1/orgs/{}/dms", f.organization),
        &f.token,
        json!({"member_id":peer}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let result: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 32 * 1024).await.unwrap()).unwrap();
    serde_json::from_value(result["id"].clone()).unwrap()
}

#[fukulow_test::test]
async fn delete_live_and_replay_frames_recheck_guest_grant_dm_grant_and_membership(pool: PgPool) {
    use hooks::Phase;
    for case in ["guest", "dm", "stale"] {
        let f = fixture(&pool).await;
        let (viewer, token) = member(&pool, f.organization).await;
        let app = delete_app(&f);
        let channel = if case == "dm" {
            open_dm(&f, &app, viewer).await
        } else {
            f.channel
        };
        if case == "guest" {
            sqlx::query("UPDATE users SET role='guest' WHERE organization_id=$1 AND id=$2")
                .bind(f.organization)
                .bind(viewer)
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query("INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)")
                .bind(f.organization).bind(channel).bind(viewer).execute(&pool).await.unwrap();
        }
        let root = post(&f, channel).await;
        let mut live = f.server.connect(&token).await;
        subscribe(&mut live, channel, 0).await;
        assert_eq!(event(&mut live).await["message"], root);
        ready(&mut live, channel, 1).await;

        let live_gate = hooks::register(channel, Phase::Live, 2);
        assert_eq!(
            delete_message(&app, &f.token, channel, &root, Uuid::new_v4())
                .await
                .status(),
            StatusCode::OK
        );
        live_gate.entered().await;
        let mut replay = f.server.connect(&token).await;
        let frame_gate = hooks::register(channel, Phase::Frame, 2);
        subscribe(&mut replay, channel, 1).await;
        frame_gate.entered().await;
        // Apply the same access recheck that fences queued frames after a committed loss.
        if case == "guest" {
            sqlx::query("DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3")
                .bind(f.organization).bind(channel).bind(viewer).execute(&pool).await.unwrap();
        } else {
            sqlx::query("UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2")
                .bind(f.organization)
                .bind(viewer)
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query("UPDATE users SET deactivated_at=NULL WHERE organization_id=$1 AND id=$2")
                .bind(f.organization)
                .bind(viewer)
                .execute(&pool)
                .await
                .unwrap();
        }
        f.state
            .session_changes
            .recheck_subscriptions(
                &f.state.pool,
                crate::auth::SubscriptionScope::Member(f.organization, viewer),
            )
            .await;
        live_gate.release();
        frame_gate.release();
        for socket in [&mut live, &mut replay] {
            if case == "guest" {
                super::access_loss::access_lost(socket, channel).await;
                subscribe(socket, channel, 1).await;
                denied(socket, channel).await;
            } else {
                closed(socket, CLOSE_ORGANIZATION_UNAVAILABLE).await;
            }
        }

        let mut authorized = f.server.connect(&f.token).await;
        subscribe(&mut authorized, channel, 1).await;
        let tombstone = event(&mut authorized).await;
        assert_eq!(tombstone["kind"], "delete");
        assert_eq!(tombstone["message"]["id"], root["id"]);
        ready(&mut authorized, channel, 2).await;
        if case != "guest" {
            let mut current = f.server.connect(&token).await;
            subscribe(&mut current, channel, 1).await;
            if case == "dm" {
                denied(&mut current, channel).await;
                let renew = request(
                    &app,
                    "POST",
                    &format!("/api/v1/orgs/{}/dms", f.organization),
                    &f.token,
                    json!({"member_id":viewer,"renew":true}),
                )
                .await;
                assert_eq!(renew.status(), StatusCode::OK);
                subscribe(&mut current, channel, 1).await;
            }
            assert_eq!(event(&mut current).await, tombstone);
            ready(&mut current, channel, 2).await;
        }
    }
}

#[fukulow_test::test]
async fn delete_with_lost_commit_response_replays_to_subscribers_without_another_write(
    pool: PgPool,
) {
    use crate::test_support::{Advisory, Blocked, Count, wait_blocked};
    let f = fixture(&pool).await;
    let app = delete_app(&f);
    let root = post(&f, f.channel).await;
    let mut subscriber = f.server.connect(&f.token).await;
    subscribe(&mut subscriber, f.channel, 1).await;
    ready(&mut subscriber, f.channel, 1).await;

    let key = Uuid::new_v4();
    let pending = messages::ambiguous_commit(key);
    let response = delete_message(&app, &f.token, f.channel, &root, key).await;
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let mut tx = pending.await.unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(tx.connection().unwrap())
        .await
        .unwrap();
    closed(&mut subscriber, 1011).await;
    let mut reconnecting = f.server.connect(&f.token).await;
    subscribe(&mut reconnecting, f.channel, 1).await;
    wait_blocked(
        &pool,
        Blocked::Advisory(Advisory::SharedBehind(pid)),
        Count::AtLeast(1),
        Duration::from_secs(5),
    )
    .await;
    tx.commit().await.unwrap();
    let tombstone = event(&mut reconnecting).await;
    assert_eq!(tombstone["kind"], "delete");
    assert_eq!(tombstone["seq"], 2);
    assert_eq!(tombstone["message"]["id"], root["id"]);
    assert_eq!(tombstone["message"]["deleted"], true);
    assert!(tombstone["message"].get("body").is_none());
    ready(&mut reconnecting, f.channel, 2).await;
}
