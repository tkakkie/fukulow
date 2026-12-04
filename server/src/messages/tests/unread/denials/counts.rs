use super::*;
use crate::messages::unread::LIST_COUNTS_SQL;
use sqlx::Row;

#[fukulow_test::test]
async fn unread_list_counts_deny_another_organization_under_rls(pool: PgPool) {
    let (app, org, _, channel, sender) = fixture(&pool).await;
    let reader_id = Uuid::new_v4();
    let reader = member(&pool, org, reader_id).await;
    let other_org = organization(&pool).await;
    let outsider = member(&pool, other_org, reader_id).await;

    sent(
        &app,
        &sender,
        channel,
        json!({
            "client_message_id": Uuid::new_v4(), "topic_name": "Private to Organization",
            "body": format!("@{{member:{reader_id}}}")
        }),
    )
    .await;
    let page = channels(&app, &reader).await;
    assert_eq!(page["channels"][0]["unread_count"], 1);
    assert_eq!(page["channels"][0]["mention_unread_count"], 1);
    assert_eq!(channels(&app, &outsider).await["channels"], json!([]));

    // Keep all binds identical, including the foreign Channel and Member. Only
    // the transaction context changes. The denied row is the unnest fallback.
    let restricted = crate::test_app_pool(pool.clone()).await;
    for (context, allowed) in [(org, true), (other_org, false)] {
        for mode in ["force_custom_plan", "force_generic_plan"] {
            crate::database::organization_read_only(&restricted, context, async |tx| {
                sqlx::query(&format!("SET LOCAL plan_cache_mode={mode}"))
                    .execute(&mut *tx)
                    .await?;
                let row = sqlx::query(LIST_COUNTS_SQL)
                    .bind(org)
                    .bind(reader_id)
                    .bind(0_i64)
                    .bind([channel])
                    .fetch_one(&mut *tx)
                    .await?;
                assert_eq!(row.get::<i64, _>("as_of_seq"), i64::from(allowed));
                assert_eq!(row.get::<i64, _>("unread_count"), i64::from(allowed));
                assert_eq!(
                    row.get::<i64, _>("mention_unread_count"),
                    i64::from(allowed)
                );
                assert_eq!(row.get::<bool, _>("missing_position"), !allowed);
                Ok::<_, sqlx::Error>(())
            })
            .await
            .unwrap();
        }
    }
    restricted.close().await;
}

async fn assert_channel_list_denial(pool: &PgPool, private: bool) {
    let (app, org, sender_id, public, sender) = fixture(pool).await;
    let denied_id = Uuid::new_v4();
    let allowed_id = Uuid::new_v4();
    let denied = member(pool, org, denied_id).await;
    let allowed = member(pool, org, allowed_id).await;
    let channel_id = if private {
        let id = Uuid::new_v4();
        channel(pool, org, id, sender_id, true).await;
        id
    } else {
        super::super::roles::role(pool, org, denied_id, "guest").await;
        super::super::roles::role(pool, org, allowed_id, "guest").await;
        public
    };
    super::super::roles::grant(pool, org, channel_id, allowed_id).await;
    sent(
        &app,
        &sender,
        channel_id,
        json!({
            "client_message_id": Uuid::new_v4(), "topic_name": "Unread",
            "body": format!("@{{member:{allowed_id}}}")
        }),
    )
    .await;
    let page = channels(&app, &allowed).await;
    let row = page["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == channel_id.to_string())
        .unwrap();
    assert_eq!(row["unread_count"], 1);
    assert_eq!(row["mention_unread_count"], 1);
    assert!(
        channels(&app, &denied).await["channels"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["id"] != channel_id.to_string())
    );
}

#[fukulow_test::test]
async fn unread_list_counts_deny_private_channel_nonmember(pool: PgPool) {
    assert_channel_list_denial(&pool, true).await;
}

#[fukulow_test::test]
async fn unread_list_counts_deny_guest_without_public_channel_grant(pool: PgPool) {
    assert_channel_list_denial(&pool, false).await;
}

#[fukulow_test::test]
async fn unread_list_counts_deny_dm_nonparticipant(pool: PgPool) {
    let (app, org, _, _, sender) = fixture(&pool).await;
    let peer = Uuid::new_v4();
    let participant = member(&pool, org, peer).await;
    let outsider = member(&pool, org, Uuid::new_v4()).await;
    let opened = request(
        &app,
        "POST",
        "/api/v1/dms",
        &sender,
        json!({"member_id":peer}),
    )
    .await;
    assert_eq!(opened.status(), StatusCode::CREATED);
    let dm = body(opened).await;
    let channel = Uuid::parse_str(dm["id"].as_str().unwrap()).unwrap();
    sent(
        &app,
        &sender,
        channel,
        input(Uuid::new_v4(), &format!("@{{member:{peer}}}")),
    )
    .await;
    let visible = request(&app, "GET", "/api/v1/dms", &participant, Value::Null).await;
    assert_eq!(visible.status(), StatusCode::OK);
    let list = body(visible).await;
    assert_eq!(list["dms"][0]["id"], dm["id"]);
    assert_eq!(list["dms"][0]["unread_count"], 1);
    assert_eq!(list["dms"][0]["mention_unread_count"], 1);
    let denied = request(&app, "GET", "/api/v1/dms", &outsider, Value::Null).await;
    assert_eq!(denied.status(), StatusCode::OK);
    assert_eq!(body(denied).await["dms"], json!([]));
}
