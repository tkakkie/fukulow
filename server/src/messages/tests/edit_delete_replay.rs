use super::*;

const EDITED_AT: &str = "2026-12-08T03:04:05.123456Z";

async fn append_position(
    pool: &PgPool,
    org: Uuid,
    channel: Uuid,
    seq: i64,
    kind: &str,
    target: Uuid,
    actor: Uuid,
) {
    sqlx::query(
        "INSERT INTO channel_log (organization_id,channel_id,event_seq,kind,message_id,sender,operation_id)
         VALUES ($1,$2,$3,$4,$5,$6,gen_random_uuid())",
    )
    .bind(org).bind(channel).bind(seq).bind(kind).bind(target).bind(actor)
    .execute(pool).await.unwrap();
}

async fn advance_watermark(pool: &PgPool, org: Uuid, channel: Uuid, seq: i64) {
    sqlx::query(
        "UPDATE channel_message_sequences SET seq=$3, mutation_seq=$3 WHERE organization_id=$1 AND channel_id=$2",
    )
    .bind(org).bind(channel).bind(seq).execute(pool).await.unwrap();
}

async fn read_events(app: &Router, token: &str, path: &str, status: StatusCode) -> Value {
    let response = request(app, "GET", path, token, Value::Null).await;
    assert_eq!(response.status(), status, "{path}");
    body(response).await
}

fn assert_tombstone(message: &Value) {
    assert_eq!(message["deleted"], true, "{message}");
    for field in [
        "body",
        "mentions",
        "edited_at",
        "reactions",
        "my_reactions",
        "reactions_version",
    ] {
        assert!(message.get(field).is_none(), "{field}: {message}");
    }
}

#[fukulow_test::test]
async fn edit_and_delete_replay_keep_original_positions_with_current_message_state(pool: PgPool) {
    let (app, org, sender, channel, token) = fixture(&pool).await;
    let mentioned = Uuid::new_v4();
    member(&pool, org, mentioned).await;
    let ack = sent(
        &app,
        &token,
        channel,
        input(Uuid::new_v4(), &format!("original @{{member:{mentioned}}}")),
    )
    .await;
    assert!(ack.get("edited_at").is_none());
    let id = serde_json::from_value(ack["id"].clone()).unwrap();
    assert_eq!(
        reactions::seed_reaction(&pool, org, channel, &ack, sender, "👍").await,
        2
    );
    append_position(&pool, org, channel, 3, "edit", id, sender).await;
    append_position(&pool, org, channel, 4, "edit", id, sender).await;
    sqlx::query(
        "UPDATE messages SET body='latest', version=4, edited_at='2026-12-08 12:04:05.123456+09'
         WHERE organization_id=$1 AND id=$2",
    )
    .bind(org)
    .bind(id)
    .execute(&pool)
    .await
    .unwrap();
    advance_watermark(&pool, org, channel, 4).await;
    let operation_id = Uuid::new_v4();
    let moved = request(
        &app,
        "POST",
        &format!("/api/v1/channels/{channel}/messages/{id}/move"),
        &token,
        json!({"operation_id": operation_id, "expected_version": 4, "topic_name": "Moved"}),
    )
    .await;
    assert_eq!(moved.status(), StatusCode::OK);
    let moved = body(moved).await;
    let scoped = crate::test_app_pool(pool.clone()).await;
    let path = format!("/api/v1/channels/{channel}/events?after_seq=0");
    for through in [5, 6] {
        if through == 6 {
            append_position(&pool, org, channel, 6, "delete", id, sender).await;
            sqlx::query(
                "UPDATE messages SET deleted=true,version=6 WHERE organization_id=$1 AND id=$2",
            )
            .bind(org)
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
            advance_watermark(&pool, org, channel, 6).await;
        }
        let http = read_events(&app, &token, &path, StatusCode::OK).await;
        let replay = authorized_replay_page(&scoped, org, (sender, 0), channel, 0, through)
            .await
            .unwrap();
        let gap = replay_page(&scoped, org, channel, 0, through)
            .await
            .unwrap();
        for page in [replay, gap] {
            let mut wire = Vec::new();
            for event in page {
                let frame = delivery::LiveMessage::from_event(event.clone()).unwrap();
                let event = serde_json::to_value(event.into_wire()).unwrap();
                assert_eq!(
                    serde_json::from_str::<Value>(frame.frame.as_str()).unwrap(),
                    event
                );
                wire.push(event);
            }
            assert_eq!(json!(wire), http["events"]);
        }
        let expected = [
            (1, "create"),
            (2, "reaction"),
            (3, "edit"),
            (4, "edit"),
            (5, "move"),
            (6, "delete"),
        ];
        let events = http["events"].as_array().unwrap();
        assert_eq!(events.len(), through as usize);
        for (event, (seq, kind)) in events.iter().zip(expected) {
            assert_eq!(event["seq"], seq);
            assert_eq!(event["kind"], kind);
            if kind == "reaction" {
                continue;
            }
            if kind == "move" {
                assert_eq!(event["root_id"], json!(id));
                assert_eq!(event["operation_id"], json!(operation_id));
                assert_eq!(event["destination_topic_id"], moved["destination_topic_id"]);
                assert!(event.get("message").is_none());
                continue;
            }
            let message = &event["message"];
            assert_eq!(message["id"], json!(id));
            assert_eq!(message["created_seq"], 1);
            assert_eq!(message["version"], through);
            if through == 6 {
                assert_tombstone(message);
            } else {
                assert_eq!(message["edited_at"], EDITED_AT);
                assert_eq!(message["body"], "latest");
                assert_eq!(message["mentions"], ack["mentions"]);
                assert_eq!(message["reactions"], json!([{"emoji":"👍","count":1}]));
                assert_eq!(message["reactions_version"], 2);
                assert!(message.get("my_reactions").is_none());
            }
        }
    }
}

#[fukulow_test::test]
async fn edit_and_delete_replay_require_channel_membership_and_organization_access(pool: PgPool) {
    let (app, org, sender, _, author) = fixture(&pool).await;
    let private = Uuid::new_v4();
    channel(&pool, org, private, sender, true).await;
    let ungranted = Uuid::new_v4();
    let nonmember = member(&pool, org, ungranted).await;
    let foreign_org = organization(&pool).await;
    let outsider = member(&pool, foreign_org, sender).await;
    let ack = sent(&app, &author, private, input(Uuid::new_v4(), "secret")).await;
    let id = serde_json::from_value(ack["id"].clone()).unwrap();
    append_position(&pool, org, private, 2, "edit", id, sender).await;
    append_position(&pool, org, private, 3, "delete", id, sender).await;
    sqlx::query("UPDATE messages SET deleted=true,version=3 WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    advance_watermark(&pool, org, private, 3).await;

    let path = format!("/api/v1/orgs/{org}/channels/{private}/events?after_seq=1");
    let allowed = read_events(&app, &author, &path, StatusCode::OK).await;
    assert_eq!(allowed["events"][0]["kind"], "edit");
    assert_eq!(allowed["events"][1]["kind"], "delete");
    for (token, error) in [
        (&nonmember, "channel not found"),
        (&outsider, "organization_unavailable"),
    ] {
        assert_eq!(
            read_events(&app, token, &path, StatusCode::NOT_FOUND).await,
            json!({"error": error})
        );
    }
    let scoped = crate::test_app_pool(pool.clone()).await;
    assert!(matches!(
        authorized_replay_page(&scoped, org, (ungranted, 0), private, 1, 3).await,
        Err(MessageError::NotFound)
    ));
    assert!(matches!(
        authorized_replay_page(&scoped, foreign_org, (sender, 0), private, 1, 3).await,
        Err(MessageError::NotFound)
    ));
    assert_eq!(
        authorized_replay_page(&scoped, org, (sender, 0), private, 1, 3)
            .await
            .unwrap()
            .len(),
        2
    );
}

#[fukulow_test::test]
async fn edit_and_delete_replay_fail_closed_on_missing_foreign_or_impossible_state(pool: PgPool) {
    use crate::database::InternalError;

    let (app, org, sender, primary, token) = fixture(&pool).await;
    let ack = sent(&app, &token, primary, input(Uuid::new_v4(), "local")).await;
    let local: Uuid = serde_json::from_value(ack["id"].clone()).unwrap();
    let other_channel = Uuid::new_v4();
    channel(&pool, org, other_channel, sender, false).await;
    let foreign_org = organization(&pool).await;
    member(&pool, foreign_org, sender).await;
    channel(&pool, foreign_org, primary, sender, false).await;
    let foreign = Uuid::new_v4();
    let cross_channel = Uuid::new_v4();
    let too_new = Uuid::new_v4();
    for (org, channel, id, seq) in [
        (foreign_org, primary, foreign, 1),
        (org, other_channel, cross_channel, 1),
        (org, primary, too_new, 3),
    ] {
        sqlx::query(
            "INSERT INTO messages (organization_id,channel_id,id,seq,sender,client_message_id,body)
             VALUES ($1,$2,$3,$4,$5,gen_random_uuid(),'other state')",
        )
        .bind(org)
        .bind(channel)
        .bind(id)
        .bind(seq)
        .bind(sender)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE messages SET version=4 WHERE organization_id=$1 AND id=$2")
            .bind(org)
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
    }
    sqlx::query("UPDATE messages SET version=2 WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(local)
        .execute(&pool)
        .await
        .unwrap();
    let scoped = crate::test_app_pool(pool.clone()).await;
    append_position(&pool, org, primary, 2, "edit", local, sender).await;
    assert_eq!(
        replay_page(&scoped, org, primary, 1, 2)
            .await
            .unwrap()
            .len(),
        1
    );
    for (kind, target) in [
        ("edit", Uuid::new_v4()),
        ("edit", foreign),
        ("edit", cross_channel),
        ("edit", too_new),
        ("delete", local),
    ] {
        sqlx::query("UPDATE channel_log SET kind=$1,message_id=$2 WHERE organization_id=$3 AND channel_id=$4 AND event_seq=2")
            .bind(kind).bind(target).bind(org).bind(primary).execute(&pool).await.unwrap();
        assert!(
            matches!(
                replay_page(&scoped, org, primary, 1, 2).await,
                Err(InternalError::Invariant)
            ),
            "{kind} {target}"
        );
        assert!(
            matches!(
                authorized_replay_page(&scoped, org, (sender, 0), primary, 1, 2).await,
                Err(MessageError::Internal(InternalError::Invariant))
            ),
            "{kind} {target}"
        );
    }
    // Position 4 is newer than the local Message version, with no coverage gap in this page.
    append_position(&pool, org, primary, 4, "edit", local, sender).await;
    assert!(matches!(
        replay_page(&scoped, org, primary, 3, 4).await,
        Err(InternalError::Invariant)
    ));
}
