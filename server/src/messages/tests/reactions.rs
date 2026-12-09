use super::*;

pub(super) async fn seed_reaction(
    pool: &PgPool,
    org: Uuid,
    channel: Uuid,
    message: &Value,
    actor: Uuid,
    emoji: &str,
) -> i64 {
    let id: Uuid = serde_json::from_value(message["id"].clone()).unwrap();
    let mut tx = pool.begin().await.unwrap();
    let position: i64 = sqlx::query_scalar(
        "UPDATE channel_message_sequences SET seq=seq+1 WHERE organization_id=$1 AND channel_id=$2 RETURNING seq",
    ).bind(org).bind(channel).fetch_one(&mut *tx).await.unwrap();
    sqlx::query(
        "INSERT INTO channel_log (organization_id,channel_id,event_seq,kind,message_id,sender,operation_id,emoji,present)
         VALUES ($1,$2,$3,'reaction',$4,$5,gen_random_uuid(),$6,true)",
    ).bind(org).bind(channel).bind(position).bind(id).bind(actor).bind(emoji)
        .execute(&mut *tx).await.unwrap();
    sqlx::query(
        "INSERT INTO message_reactions (organization_id,message_id,member_id,emoji)
         VALUES ($1,$2,$3,$4)",
    )
    .bind(org)
    .bind(id)
    .bind(actor)
    .bind(emoji)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO message_reaction_counts (organization_id,message_id,emoji,count)
         VALUES ($1,$2,$3,1)
         ON CONFLICT (organization_id,message_id,emoji) DO UPDATE SET count=message_reaction_counts.count+1",
    ).bind(org).bind(id).bind(emoji).execute(&mut *tx).await.unwrap();
    sqlx::query("UPDATE messages SET reactions_version=$3 WHERE organization_id=$1 AND channel_id=$2 AND id=$4")
        .bind(org).bind(channel).bind(position).bind(id).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    position
}

async fn read(app: &Router, token: &str, path: &str, expected: StatusCode) -> Value {
    let response = request(app, "GET", &format!("/api/v1{path}"), token, Value::Null).await;
    assert_eq!(response.status(), expected, "{path}");
    body(response).await
}

#[fukulow_test::test]
async fn reaction_read_pages_observe_latest_counts_and_own_set_at_fixed_w(pool: PgPool) {
    let (app, org, sender, channel, author) = fixture(&pool).await;
    let reader = Uuid::new_v4();
    let viewer = member(&pool, org, reader).await;
    let root = sent(
        &app,
        &author,
        channel,
        json!({
            "client_message_id":Uuid::new_v4(), "body":"root", "topic_name":"Reactions",
        }),
    )
    .await;
    let root_id = root["id"].as_str().unwrap();
    let topic = root["topic_id"].as_str().unwrap();
    let base = format!("/channels/{channel}");
    let early = read(&app, &author, &format!("{base}/messages"), StatusCode::OK).await;
    assert_eq!(early["observed_seq"], 1);
    assert_eq!(early["messages"][0]["reactions"], json!([]));
    assert_eq!(early["messages"][0]["reactions_version"], 0);
    assert_eq!(
        seed_reaction(&pool, org, channel, &root, sender, "👍").await,
        2
    );
    let gate = history::pause_page_snapshot(channel);
    let snapshot = {
        let (app, base, viewer) = (app.clone(), base.clone(), viewer.clone());
        tokio::spawn(async move {
            read(&app, &viewer, &format!("{base}/messages"), StatusCode::OK).await
        })
    };
    gate.entered().await;
    assert_eq!(
        seed_reaction(&pool, org, channel, &root, reader, "😮").await,
        3
    );
    gate.release();
    let earlier = snapshot.await.unwrap();
    assert_eq!(earlier["observed_seq"], 2);
    assert_eq!(earlier["messages"][0]["reactions_version"], 2);
    assert_eq!(
        earlier["messages"][0]["reactions"],
        json!([{"emoji":"👍","count":1}])
    );
    assert_eq!(earlier["messages"][0]["my_reactions"], json!([]));

    for (token, own) in [(&author, "👍"), (&viewer, "😮")] {
        for (path, message, window) in [
            (format!("{base}/messages?as_of_seq=1"), "/messages/0", ""),
            (
                format!("{base}/topics/{topic}/messages?as_of_seq=1"),
                "/messages/0",
                "",
            ),
            (
                format!("{base}/messages/{root_id}/chain?as_of_seq=1"),
                "/messages/0",
                "",
            ),
            (
                format!("{base}/timeline?as_of_seq=1"),
                "/items/0/topic/latest_message",
                "",
            ),
            (
                format!("{base}/topics?as_of_seq=1"),
                "/topics/0/latest_message",
                "",
            ),
            (
                format!("{base}/topics/{topic}"),
                "/topic/latest_message",
                "",
            ),
            (
                format!("/orgs/{org}/initial-timeline?channel_id={channel}"),
                "/timeline/page/items/0/topic/latest_message",
                "/timeline/page",
            ),
        ] {
            let response = read(&app, token, &path, StatusCode::OK).await;
            let page = response.pointer(window).unwrap();
            assert_eq!(page["observed_seq"], 3, "{path}");
            assert_eq!(
                page["as_of_seq"],
                if path.ends_with("as_of_seq=1") { 1 } else { 3 }
            );
            let message = response.pointer(message).unwrap();
            assert_eq!(message["version"], 1, "{path}");
            assert_eq!(message["reactions_version"], 3, "{path}");
            assert_eq!(
                message["reactions"],
                json!([{"emoji":"👍","count":1},{"emoji":"😮","count":1}])
            );
            assert_eq!(message["my_reactions"], json!([own]), "{path}");
        }
    }
}

#[fukulow_test::test]
async fn reaction_positions_hydrate_current_state_on_replay_refill_and_rest(pool: PgPool) {
    let (app, org, sender, channel, author) = fixture(&pool).await;
    let other_actor = Uuid::new_v4();
    member(&pool, org, other_actor).await;
    let root = sent(
        &app,
        &author,
        channel,
        input(Uuid::new_v4(), "reaction target"),
    )
    .await;
    seed_reaction(&pool, org, channel, &root, other_actor, "😮").await;
    seed_reaction(&pool, org, channel, &root, sender, "👍").await;
    seed_reaction(&pool, org, channel, &root, other_actor, "👍").await;
    let tombstone = sent(&app, &author, channel, input(Uuid::new_v4(), "deleted")).await;
    seed_reaction(&pool, org, channel, &tombstone, sender, "👍").await;
    let tombstone_id: Uuid = serde_json::from_value(tombstone["id"].clone()).unwrap();
    // Leave the rows in place to prove the read-side tombstone fence.
    sqlx::query("UPDATE messages SET deleted=true,version=6 WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(tombstone_id)
        .execute(&pool)
        .await
        .unwrap();
    let app_pool = crate::test_app_pool(pool.clone()).await;
    let wire = |events: Vec<ChannelEvent>| {
        serde_json::to_value(
            events
                .into_iter()
                .map(ChannelEvent::into_wire)
                .collect::<Vec<_>>(),
        )
        .unwrap()
    };
    let shared = wire(replay_page(&app_pool, org, channel, 0, 6).await.unwrap());
    let replay = wire(
        authorized_replay_page(&app_pool, org, (sender, 0), channel, 0, 6)
            .await
            .unwrap(),
    );
    let rest = read(
        &app,
        &author,
        &format!("/channels/{channel}/events?after_seq=0"),
        StatusCode::OK,
    )
    .await;
    assert_eq!(shared, replay);
    assert_eq!(shared, rest["events"]);
    assert_eq!(shared[0]["message"]["reactions_version"], 4);
    assert_eq!(shared[0]["message"]["reactions"], shared[1]["reactions"]);
    let create_only = wire(replay_page(&app_pool, org, channel, 0, 1).await.unwrap());
    assert_eq!(create_only, json!([shared[0]]));
    assert!(shared[0]["message"].get("my_reactions").is_none());
    for (index, emoji, actor) in [
        (1, "😮", other_actor),
        (2, "👍", sender),
        (3, "👍", other_actor),
    ] {
        let event = &shared[index];
        assert_eq!(event["seq"], (index + 1) as i64);
        assert_eq!(event["kind"], "reaction");
        assert_eq!(event["message_id"], root["id"]);
        assert_eq!(event["actor_member_id"], json!(actor));
        assert_eq!(event["emoji"], emoji);
        assert_eq!(event["present"], true);
        assert_eq!(event["reactions_version"], 4);
        assert_eq!(
            event["reactions"],
            json!([{"emoji":"👍","count":2},{"emoji":"😮","count":1}])
        );
        assert!(event.get("my_reactions").is_none());
    }
    for deleted in [&shared[4]["message"], &shared[5]] {
        assert_eq!(deleted["deleted"], true);
        assert!(deleted.get("reactions").is_none());
        assert!(deleted.get("my_reactions").is_none());
    }
    for (after, limit, end, has_more) in [
        (0, 1, 1, true),
        (1, 2, 3, true),
        (3, 2, 5, true),
        (5, 2, 6, false),
        (6, 2, 6, false),
        (0, 200, 6, false),
    ] {
        let page = read(
            &app,
            &author,
            &format!("/channels/{channel}/events?after_seq={after}&limit={limit}"),
            StatusCode::OK,
        )
        .await;
        assert_eq!(
            page["events"],
            json!(&shared.as_array().unwrap()[after..end])
        );
        assert_eq!(page["has_more"], has_more);
    }
    let history = read(
        &app,
        &author,
        &format!("/channels/{channel}/messages"),
        StatusCode::OK,
    )
    .await;
    assert!(history["messages"][1].get("reactions").is_none());
    assert!(history["messages"][1].get("my_reactions").is_none());

    let other = Uuid::new_v4();
    super::channel(&pool, org, other, sender, false).await;
    let foreign = sent(
        &app,
        &author,
        other,
        input(Uuid::new_v4(), "another Channel"),
    )
    .await;
    let foreign_id: Uuid = serde_json::from_value(foreign["id"].clone()).unwrap();
    // The batch can see this count under Organization RLS, but the Channel
    // state lookup must still leave the corrupt position unhydrated.
    assert_eq!(
        seed_reaction(&pool, org, other, &foreign, sender, "👍").await,
        2
    );
    sqlx::query("UPDATE channel_log SET message_id=$3 WHERE organization_id=$1 AND channel_id=$2 AND event_seq=2")
        .bind(org).bind(channel).bind(foreign_id).execute(&pool).await.unwrap();
    assert!(replay_page(&app_pool, org, channel, 0, 6).await.is_err());
    assert!(
        authorized_replay_page(&app_pool, org, (sender, 0), channel, 0, 6)
            .await
            .is_err()
    );
    let denied = read(
        &app,
        &author,
        &format!("/channels/{channel}/events?after_seq=0"),
        StatusCode::INTERNAL_SERVER_ERROR,
    )
    .await;
    assert_eq!(denied, json!({"error":"internal error"}));
}

#[fukulow_test::test]
async fn replay_distinguishes_empty_reaction_state_from_never_reacted(pool: PgPool) {
    let (app, org, actor, channel, token) = fixture(&pool).await;
    let root = sent(&app, &token, channel, input(Uuid::new_v4(), "reacted")).await;
    assert_eq!(
        seed_reaction(&pool, org, channel, &root, actor, "👍").await,
        2
    );
    let id = support::message_id(&root);
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("DELETE FROM message_reactions WHERE organization_id=$1 AND message_id=$2")
        .bind(org)
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("DELETE FROM message_reaction_counts WHERE organization_id=$1 AND message_id=$2")
        .bind(org)
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE messages SET reactions_version=3 WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE channel_message_sequences SET seq=3 WHERE organization_id=$1 AND channel_id=$2",
    )
    .bind(org)
    .bind(channel)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO channel_log (organization_id,channel_id,event_seq,kind,message_id,sender,operation_id,emoji,present)
         VALUES ($1,$2,3,'reaction',$3,$4,gen_random_uuid(),'👍',false)",
    ).bind(org).bind(channel).bind(id).bind(actor).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    sent(
        &app,
        &token,
        channel,
        input(Uuid::new_v4(), "never reacted"),
    )
    .await;

    let page = read(
        &app,
        &token,
        &format!("/channels/{channel}/events?after_seq=0"),
        StatusCode::OK,
    )
    .await;
    let events = page["events"].as_array().unwrap();
    assert_eq!(events.len(), 4);
    assert_eq!(events[0]["message"]["reactions"], json!([]));
    assert_eq!(events[0]["message"]["reactions_version"], 3);
    for event in &events[1..3] {
        assert_eq!(event["reactions"], json!([]));
        assert_eq!(event["reactions_version"], 3);
        assert_eq!(event["actor_member_id"], json!(actor));
        assert!(event.get("my_reactions").is_none());
    }
    assert_eq!(events[1]["present"], true);
    assert_eq!(events[2]["present"], false);
    assert!(events[3]["message"].get("reactions").is_none());
    assert!(events[3]["message"].get("reactions_version").is_none());

    let scoped = crate::test_app_pool(pool.clone()).await;
    let create_only = replay_page(&scoped, org, channel, 0, 1).await.unwrap();
    assert_eq!(
        serde_json::to_value(create_only[0].clone().into_wire()).unwrap(),
        events[0]
    );
}

#[fukulow_test::test]
async fn replay_reaction_arrays_reject_malformed_rows(pool: PgPool) {
    for (emojis, counts) in [
        ("ARRAY['👍']", "ARRAY[]::bigint[]"),
        ("ARRAY[]::text[]", "ARRAY[1::bigint]"),
        ("NULL::text[]", "ARRAY[]::bigint[]"),
        ("ARRAY[]::text[]", "NULL::bigint[]"),
        ("ARRAY[NULL::text]", "ARRAY[1::bigint]"),
        ("ARRAY['👍']", "ARRAY[NULL::bigint]"),
    ] {
        let row = sqlx::query(&format!(
            "SELECT {emojis} AS reaction_emojis, {counts} AS reaction_counts"
        ))
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(super::super::reactions::read::replay_counts_from_row(&row).is_err());
    }
}

#[fukulow_test::test]
async fn reaction_reads_replay_and_shared_refill_require_current_channel_access(pool: PgPool) {
    let (app, org, sender, public, author) = fixture(&pool).await;
    let private = Uuid::new_v4();
    channel(&pool, org, private, sender, true).await;
    let outsider_id = Uuid::new_v4();
    let outsider = member(&pool, org, outsider_id).await;
    let guest_id = Uuid::new_v4();
    let guest = member(&pool, org, guest_id).await;
    sqlx::query("UPDATE users SET role='guest' WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(guest_id)
        .execute(&pool)
        .await
        .unwrap();
    let peer = Uuid::new_v4();
    let peer_token = member(&pool, org, peer).await;
    let dm = request(
        &app,
        "POST",
        "/api/v1/dms",
        &author,
        json!({"member_id":peer}),
    )
    .await;
    assert_eq!(dm.status(), StatusCode::CREATED);
    let dm: Uuid = serde_json::from_value(body(dm).await["id"].clone()).unwrap();
    let foreign_org = organization(&pool).await;
    let foreign_id = Uuid::new_v4();
    let foreign = member(&pool, foreign_org, foreign_id).await;
    let stale_id = Uuid::new_v4();
    let stale = member(&pool, org, stale_id).await;
    let stale_auth = membership::captured_auth(&pool, &stale).await;
    let app_pool = crate::test_app_pool(pool.clone()).await;

    let mut public_id = None;
    for (target, denied_id, denied, allowed_id, allowed) in [
        (public, guest_id, &guest, outsider_id, &outsider),
        (private, outsider_id, &outsider, sender, &author),
        (dm, outsider_id, &outsider, peer, &peer_token),
    ] {
        let origin = format!("/channels/{target}");
        let root = sent(&app, &author, target, input(Uuid::new_v4(), "protected")).await;
        if target == public {
            public_id = root["id"].as_str().map(str::to_owned);
        }
        seed_reaction(&pool, org, target, &root, sender, "👍").await;
        sent(&app, &author, target, input(Uuid::new_v4(), "advance")).await;
        for suffix in ["/messages", "/events?after_seq=0"] {
            for credential in [denied, &foreign] {
                let error = read(
                    &app,
                    credential,
                    &format!("{origin}{suffix}"),
                    StatusCode::NOT_FOUND,
                )
                .await;
                assert_eq!(error["error"], "channel not found");
            }
        }
        let rest = read(&app, allowed, &format!("{origin}/messages"), StatusCode::OK).await;
        assert_eq!(rest["messages"][0]["reactions"][0]["emoji"], "👍");
        let rest = read(
            &app,
            allowed,
            &format!("{origin}/events?after_seq=0"),
            StatusCode::OK,
        )
        .await;
        assert_eq!(rest["events"][1]["kind"], "reaction");
        for (scope, id) in [(org, denied_id), (foreign_org, foreign_id)] {
            assert!(matches!(
                authorized_replay_page(&app_pool, scope, (id, 0), target, 0, 3).await,
                Err(MessageError::NotFound)
            ));
        }
        let replay = authorized_replay_page(&app_pool, org, (allowed_id, 0), target, 0, 3)
            .await
            .unwrap();
        assert!(matches!(
            replay[1].clone().into_wire(),
            fukulow_api::ServerEvent::Reaction(_)
        ));

        if target == public {
            assert_eq!(
                authorized_replay_page(&app_pool, org, (stale_id, 0), target, 0, 3)
                    .await
                    .unwrap()
                    .len(),
                3
            );
            for sql in [
                "UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2",
                "UPDATE users SET deactivated_at=NULL WHERE organization_id=$1 AND id=$2",
            ] {
                sqlx::query(sql)
                    .bind(org)
                    .bind(stale_id)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
            let state = AppState::for_test(pool.clone()).await;
            let denied = super::super::list_messages(
                State(state.clone()),
                stale_auth.clone(),
                Ok(Path((org, target))),
                Ok(Query(serde_json::from_value(json!({})).unwrap())),
            )
            .await
            .unwrap_err();
            assert!(matches!(denied, MessageError::OrganizationUnavailable));
            let denied = super::super::list_channel_events(
                State(state),
                stale_auth.clone(),
                Ok(Path((org, target))),
                Ok(Query(fukulow_api::ListChannelEventsQuery {
                    history_generation: None,
                    after_seq: 0,
                    limit: None,
                })),
            )
            .await
            .unwrap_err();
            assert!(matches!(denied, MessageError::OrganizationUnavailable));
            assert!(matches!(
                authorized_replay_page(&app_pool, org, (stale_id, 0), target, 0, 3).await,
                Err(MessageError::OrganizationUnavailable)
            ));
        }

        let delivery = Delivery::default();
        let mut denied_queue = delivery.queue(org, (denied_id, 0), 256);
        let mut foreign_queue = delivery.queue(foreign_org, (foreign_id, 0), 256);
        let mut stale_queue = delivery.queue(org, (stale_id, 0), 256);
        let mut control_queue = delivery.queue(org, (allowed_id, 0), 256);
        for queue in [
            &mut denied_queue,
            &mut foreign_queue,
            &mut stale_queue,
            &mut control_queue,
        ] {
            queue.subscribe(target);
        }
        let mut first = delivery.notification(org, target, 1);
        delivery
            .notification(org, target, 3)
            .spawn(app_pool.clone(), replay[2].clone());
        delivery.flush().await;
        first.complete();
        let frames: Vec<_> = (0..3)
            .map(|_| control_queue.events.try_recv().unwrap())
            .collect();
        let frame: fukulow_api::ServerEvent =
            serde_json::from_str(frames[1].frame.as_str()).unwrap();
        assert!(matches!(frame, fukulow_api::ServerEvent::Reaction(_)));
        for queue in [&mut denied_queue, &mut foreign_queue, &mut stale_queue] {
            assert!(queue.events.try_recv().is_err());
        }

        if target == dm {
            continue;
        }
        sqlx::query(
            "INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)",
        )
        .bind(org)
        .bind(target)
        .bind(denied_id)
        .execute(&pool)
        .await
        .unwrap();

        for (emoji, granted) in [("😮", true), ("❤️", false)] {
            if !granted {
                let removed = sqlx::query(
                    "DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3",
                )
                .bind(org)
                .bind(target)
                .bind(denied_id)
                .execute(&pool)
                .await
                .unwrap();
                assert_eq!(removed.rows_affected(), 1);
            }

            // Publish a new Reaction to the same subscriptions on both sides of revocation.
            let seq = seed_reaction(&pool, org, target, &root, sender, emoji).await;
            let status = if granted {
                StatusCode::OK
            } else {
                StatusCode::NOT_FOUND
            };
            for (suffix, pointer) in [
                ("/messages", "/messages/0/reactions"),
                ("/events?after_seq=0", "/events"),
            ] {
                let path = format!("{origin}{suffix}");
                let response = read(&app, denied, &path, status).await;
                let control = read(&app, allowed, &path, StatusCode::OK).await;
                let control = control.pointer(pointer).unwrap();
                assert!(
                    control
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|entry| entry["emoji"] == emoji)
                );
                if granted {
                    assert_eq!(response.pointer(pointer).unwrap(), control);
                } else {
                    assert_eq!(response["error"], "channel not found");
                }
            }

            let replay =
                authorized_replay_page(&app_pool, org, (denied_id, 0), target, seq - 1, seq).await;
            if granted {
                assert!(matches!(
                    replay.unwrap()[0].clone().into_wire(),
                    fukulow_api::ServerEvent::Reaction(event) if event.seq == seq
                ));
            } else {
                assert!(matches!(replay, Err(MessageError::NotFound)));
            }
            let control =
                authorized_replay_page(&app_pool, org, (allowed_id, 0), target, seq - 1, seq)
                    .await
                    .unwrap()
                    .into_iter()
                    .next()
                    .unwrap();
            delivery
                .notification(org, target, seq)
                .spawn(app_pool.clone(), control);
            delivery.flush().await;
            let control = control_queue.events.try_recv().unwrap();
            let frame: fukulow_api::ServerEvent =
                serde_json::from_str(control.frame.as_str()).unwrap();
            assert!(matches!(
                frame,
                fukulow_api::ServerEvent::Reaction(event) if event.seq == seq && event.emoji == emoji
            ));
            if granted {
                let frame = denied_queue.events.try_recv().unwrap();
                assert_eq!(frame.frame.as_str(), control.frame.as_str());
            } else {
                assert!(denied_queue.events.try_recv().is_err());
            }
        }
    }

    let chain = format!("/channels/{private}/messages/{}/chain", public_id.unwrap());
    let error = read(&app, &author, &chain, StatusCode::NOT_FOUND).await;
    assert_eq!(error["error"], "reply_chain_not_found");
    let original = chain.replace(&private.to_string(), &public.to_string());
    let control = read(&app, &author, &original, StatusCode::OK).await;
    assert_eq!(
        control["messages"][0]["reactions"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
}
