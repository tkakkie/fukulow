use super::*;
use sqlx::Acquire;

#[fukulow_test::test]
async fn deleting_erases_payload_and_tombstones_cannot_be_restored(pool: PgPool) {
    let (app, org, _, channel, token) = fixture(&pool).await;
    let ack = sent(&app, &token, channel, input(Uuid::new_v4(), "original")).await;
    let id: Uuid = serde_json::from_value(ack["id"].clone()).unwrap();
    let receipt: Vec<u8> = sqlx::query_scalar("SELECT send_digest FROM messages WHERE id=$1")
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
    let live: (String, bool) = sqlx::query_as(
        "UPDATE messages SET body='edited', edited_at=now() WHERE organization_id=$1 AND id=$2
         RETURNING body, edited_at IS NOT NULL",
    )
    .bind(org)
    .bind(id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(live, ("edited".into(), true));
    let deleted: (String, bool, Vec<u8>) = sqlx::query_as(
        "UPDATE messages SET deleted=true, version=2 WHERE organization_id=$1 AND id=$2
         RETURNING body, edited_at IS NULL, send_digest",
    )
    .bind(org)
    .bind(id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(deleted, (String::new(), true, receipt));
    for assignment in ["deleted=false", "body='restored'", "edited_at=now()"] {
        let error = sqlx::query(&format!(
            "UPDATE messages SET {assignment} WHERE organization_id=$1 AND id=$2"
        ))
        .bind(org)
        .bind(id)
        .execute(&pool)
        .await
        .unwrap_err();
        assert_eq!(
            error.as_database_error().unwrap().message(),
            "Message tombstone is irreversible"
        );
    }
}

#[fukulow_test::test]
async fn tombstone_trigger_allows_legacy_inserts_and_ignores_move_and_reaction_columns(
    pool: PgPool,
) {
    let (app, org, sender, channel, token) = fixture(&pool).await;
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO messages (organization_id, channel_id, id, seq, sender, client_message_id, body, deleted, edited_at)
         VALUES ($1,$2,gen_random_uuid(),1,$3,gen_random_uuid(),'legacy payload',true,now()) RETURNING id",
    ).bind(org).bind(channel).bind(sender).fetch_one(&pool).await.unwrap();
    for assignment in ["topic_id=NULL, version=2", "reactions_version=3"] {
        sqlx::query(&format!(
            "UPDATE messages SET {assignment} WHERE organization_id=$1 AND id=$2"
        ))
        .bind(org)
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    }
    let retained: (String, bool) = sqlx::query_as(
        "SELECT body, edited_at IS NOT NULL FROM messages WHERE organization_id=$1 AND id=$2",
    )
    .bind(org)
    .bind(id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(retained, ("legacy payload".into(), true));
    sqlx::query(
        "INSERT INTO channel_message_sequences (organization_id,channel_id,seq) VALUES ($1,$2,3)",
    )
    .bind(org)
    .bind(channel)
    .execute(&pool)
    .await
    .unwrap();
    let page = list(&app, &token, channel, "").await;
    let message = &page["messages"][0];
    assert_eq!(message["id"], json!(id));
    assert_eq!(message["deleted"], true);
    for field in ["body", "mentions", "edited_at"] {
        assert!(message.get(field).is_none(), "{field}: {message}");
    }
}

#[fukulow_test::test]
async fn message_runtime_role_can_update_edited_at_but_cannot_update_immutable_columns(
    pool: PgPool,
) {
    let (app, org, _, channel, token) = fixture(&pool).await;
    let ack = sent(&app, &token, channel, input(Uuid::new_v4(), "original")).await;
    let id: Uuid = serde_json::from_value(ack["id"].clone()).unwrap();
    let runtime = crate::test_app_pool(pool.clone()).await;
    let mut tx = runtime.begin().await.unwrap();
    sqlx::query("SELECT set_config('fukulow.organization_id',$1,true)")
        .bind(org.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let edited: bool = sqlx::query_scalar(
        "UPDATE messages SET edited_at=now() WHERE organization_id=$1 AND id=$2
         RETURNING edited_at IS NOT NULL",
    )
    .bind(org)
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert!(edited);
    for column in [
        "organization_id",
        "channel_id",
        "id",
        "seq",
        "sender",
        "client_message_id",
        "send_digest",
        "created_at",
        "reply_to_id",
        "reply_root_id",
    ] {
        let mut savepoint = tx.begin().await.unwrap();
        let error = sqlx::query(&format!(
            "UPDATE messages SET {column}={column} WHERE organization_id=$1 AND id=$2"
        ))
        .bind(org)
        .bind(id)
        .execute(&mut *savepoint)
        .await
        .unwrap_err();
        assert_eq!(
            error.as_database_error().unwrap().code().as_deref(),
            Some("42501"),
            "{column}"
        );
        savepoint.rollback().await.unwrap();
    }
}

#[fukulow_test::test]
async fn edit_and_delete_log_rows_require_an_operation_and_empty_topic_and_reaction_fields(
    pool: PgPool,
) {
    let (_, org, sender, channel, _) = fixture(&pool).await;
    let id = Uuid::new_v4();
    for kind in ["edit", "delete"] {
        for (field, operation, source, destination, emoji, present) in [
            ("valid", Some(Uuid::new_v4()), None, None, None, None),
            ("operation", None, None, None, None, None),
            (
                "source",
                Some(Uuid::new_v4()),
                Some(Uuid::new_v4()),
                None,
                None,
                None,
            ),
            (
                "destination",
                Some(Uuid::new_v4()),
                None,
                Some(Uuid::new_v4()),
                None,
                None,
            ),
            ("emoji", Some(Uuid::new_v4()), None, None, Some("👍"), None),
            (
                "present",
                Some(Uuid::new_v4()),
                None,
                None,
                None,
                Some(false),
            ),
        ] {
            let result = sqlx::query(
                "INSERT INTO channel_log (organization_id,channel_id,event_seq,kind,message_id,sender,
                     operation_id,source_topic_id,destination_topic_id,emoji,present)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
            ).bind(org).bind(channel).bind(if kind == "edit" { 2_i64 } else { 3 })
                .bind(kind).bind(id).bind(sender).bind(operation).bind(source).bind(destination).bind(emoji)
                .bind(present).execute(&pool).await;
            match field {
                "valid" => assert_eq!(result.unwrap().rows_affected(), 1),
                "operation" => assert_eq!(
                    result
                        .unwrap_err()
                        .as_database_error()
                        .unwrap()
                        .code()
                        .as_deref(),
                    Some("23502")
                ),
                _ => assert_eq!(
                    result
                        .unwrap_err()
                        .as_database_error()
                        .unwrap()
                        .constraint(),
                    Some("channel_log_event_shape"),
                    "{kind} {field}"
                ),
            }
            if field == "valid" {
                sqlx::query("DELETE FROM channel_log WHERE organization_id=$1 AND channel_id=$2 AND kind=$3")
                    .bind(org).bind(channel).bind(kind).execute(&pool).await.unwrap();
            }
        }
        sqlx::query(
            "INSERT INTO operation_receipts (organization_id,actor,operation_id,kind,channel_id,target_id,
                 intent_digest,outcome_version,outcome_deleted)
             VALUES ($1,$2,gen_random_uuid(),$3,$4,$5,sha256('intent'::bytea),2,$3='delete')",
        ).bind(org).bind(sender).bind(kind).bind(channel).bind(id).execute(&pool).await.unwrap();
    }
}
