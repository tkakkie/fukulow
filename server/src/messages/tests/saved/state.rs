use super::*;

#[fukulow_test::test]
async fn reads_filter_access_loss_and_deletion(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (actor, token) = f.member("member").await;
    let private = f.channel(true).await;
    let guest_channel = f.channel(false).await;
    let dm = create_dm(&f.app, &f.token, actor).await;
    let private_message = f.post(private, "hidden private body").await;
    let public_message = f.post(f.public, "hidden after demotion").await;
    let dm_message = f.post(dm, "hidden DM content").await;
    let guest_message = f
        .post(guest_channel, "hidden after public grant revocation")
        .await;
    f.grant(private, actor).await;
    f.grant(guest_channel, actor).await;
    for (channel, message) in [
        (private, &private_message),
        (dm, &dm_message),
        (f.public, &public_message),
        (guest_channel, &guest_message),
    ] {
        f.save(&token, channel, id(message)).await;
    }
    let all = [
        id(&guest_message),
        id(&public_message),
        id(&dm_message),
        id(&private_message),
    ];
    f.view(&token, &all, 0).await;

    f.revoke(private, actor).await;
    let page = f.view(&token, &all[..3], 1).await;
    no_disclosure(&page, &private_message);
    f.grant(private, actor).await;
    f.view(&token, &all, 0).await;

    role(&f.pools.admin, f.org, actor, "guest").await;
    let page = f.view(&token, &[all[0], all[2], all[3]], 1).await;
    no_disclosure(&page, &public_message);
    f.revoke(guest_channel, actor).await;
    let page = f.view(&token, &all[2..], 2).await;
    no_disclosure(&page, &guest_message);
    let mut tx = f.pools.admin.begin().await.unwrap();
    for table in ["dm_discovery", "channel_members"] {
        let removed = sqlx::query(&format!(
            "DELETE FROM {table} WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3"
        ))
        .bind(f.org)
        .bind(dm)
        .bind(actor)
        .execute(&mut *tx)
        .await
        .unwrap();
        assert_eq!(removed.rows_affected(), 1);
    }
    tx.commit().await.unwrap();
    let page = f.view(&token, &all[3..], 3).await;
    no_disclosure(&page, &dm_message);

    deactivate(&f.pools.admin, f.org, actor, true).await;
    let page = f.view(&token, &[], 4).await;
    no_disclosure(&page, &private_message);
    let renew = request(
        &f.app,
        "POST",
        "/api/v1/dms",
        &f.token,
        json!({"member_id":actor, "renew":true}),
    )
    .await;
    assert_eq!(ok(renew).await["id"], json!(dm));
    f.view(&token, &[all[2]], 3).await;

    let deleted = f
        .mutate(
            dm,
            all[2],
            "delete",
            json!({"operation_id":Uuid::new_v4(), "expected_version":dm_message["version"]}),
        )
        .await;
    assert_eq!(deleted["message"]["deleted"], true);
    let page = f.view(&token, &[], 4).await;
    for message in [
        &private_message,
        &public_message,
        &dm_message,
        &guest_message,
    ] {
        no_disclosure(&page, message);
    }
    f.deny_save(
        actor,
        &token,
        dm,
        all[2],
        StatusCode::CONFLICT,
        "message_deleted",
    )
    .await;
    assert_eq!(f.rows(actor).await.len(), 4);
}

#[fukulow_test::test]
async fn clear_removes_only_own_hidden_rows(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (actor, token) = f.member("member").await;
    let (other, other_token) = f.member("admin").await;
    let private = f.channel(true).await;
    let dm = create_dm(&f.app, &f.token, actor).await;
    let demotion_scope = f.channel(false).await;
    let hidden = f.post(private, "hidden private").await;
    let demoted = f.post(demotion_scope, "public before demotion").await;
    let lapsed = f.post(dm, "lapsed DM").await;
    let deleted = f.post(f.public, "deleted body").await;
    let visible = f.post(f.public, "kept item").await;

    f.grant(private, actor).await;
    f.grant(private, other).await;
    f.save(&other_token, private, id(&hidden)).await;
    f.save(&f.token, f.public, id(&deleted)).await;
    for (channel, message) in [
        (private, &hidden),
        (demotion_scope, &demoted),
        (dm, &lapsed),
        (f.public, &deleted),
        (f.public, &visible),
    ] {
        f.save(&token, channel, id(message)).await;
    }
    f.view(
        &token,
        &[
            id(&visible),
            id(&deleted),
            id(&lapsed),
            id(&demoted),
            id(&hidden),
        ],
        0,
    )
    .await;
    f.view(&other_token, &[id(&hidden)], 0).await;
    f.view(&f.token, &[id(&deleted)], 0).await;

    f.revoke(private, actor).await;
    f.revoke(private, other).await;
    deactivate(&f.pools.admin, f.org, actor, true).await;
    role(&f.pools.admin, f.org, actor, "guest").await;
    f.grant(f.public, actor).await;
    f.mutate(
        f.public,
        id(&deleted),
        "delete",
        json!({"operation_id":Uuid::new_v4(), "expected_version":deleted["version"]}),
    )
    .await;
    let page = f.view(&token, &[id(&visible)], 4).await;
    for message in [&hidden, &demoted, &lapsed] {
        no_disclosure(&page, message);
    }
    assert!(!page.to_string().contains(deleted["body"].as_str().unwrap()));
    assert!(!page.to_string().contains(deleted["id"].as_str().unwrap()));

    for outsider_role in ["owner", "admin"] {
        let (_, outsider) = f.member(outsider_role).await;
        f.view(&outsider, &[], 0).await;
        f.clear(&outsider, 0).await;
    }
    f.clear(&token, 4).await;
    assert_eq!(f.rows(actor).await, [id(&visible)]);
    f.view(&token, &[id(&visible)], 0).await;
    f.clear(&token, 0).await;
    f.view(&other_token, &[], 1).await;
    f.view(&f.token, &[], 1).await;
    assert_eq!(f.rows(other).await, [id(&hidden)]);
    assert_eq!(f.rows(f.author).await, [id(&deleted)]);
    f.grant(private, other).await;
    f.view(&other_token, &[id(&hidden)], 0).await;

    // Single DELETE can remove a known saved id without current Channel access.
    f.revoke(private, other).await;
    f.unsave(&other_token, private, id(&hidden)).await;
    f.view(&other_token, &[], 0).await;
}

#[fukulow_test::test]
async fn saved_returns_current_message_after_move_edit_and_archive(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let original = f.post(f.public, "original content").await;
    let message = id(&original);
    f.save(&f.token, f.public, message).await;
    let first = f.view(&f.token, &[message], 0).await;
    let first = &first["items"][0];
    assert_eq!(first["message"]["body"], "original content");
    assert_eq!(first["channel_kind"], "channel");
    assert_eq!(first["message"]["deleted"], false);
    assert!(first["message"].get("reactions").is_none());
    let moved = f.mutate(f.public, message, "move", json!({"operation_id":Uuid::new_v4(), "expected_version":original["version"], "topic_name":"Destination"})).await;
    let page = f.view(&f.token, &[message], 0).await;
    let moved_item = &page["items"][0];
    assert_eq!(
        moved_item["message"]["topic_id"],
        moved["destination_topic_id"]
    );
    assert_eq!(
        moved_item["message"]["created_seq"],
        original["created_seq"]
    );
    assert_eq!(moved_item["saved_at"], first["saved_at"]);
    let edited = f.mutate(f.public, message, "edit", json!({"operation_id":Uuid::new_v4(), "expected_version":moved["chain_version"], "body":"edited content"})).await;
    let page = f.view(&f.token, &[message], 0).await;
    assert_eq!(page["items"][0]["message"]["body"], "edited content");
    assert_eq!(
        page["items"][0]["message"]["edited_at"],
        edited["message"]["edited_at"]
    );
    assert_eq!(page["items"][0]["saved_at"], first["saved_at"]);

    let archived = f.post(f.public, "saved after archive").await;
    let response = request(
        &f.app,
        "PATCH",
        &format!("/api/v1/channels/{}", f.public),
        &f.token,
        json!({"archived":true}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    f.view(&f.token, &[message], 0).await;
    f.save(&f.token, f.public, id(&archived)).await;
    f.view(&f.token, &[id(&archived), message], 0).await;
}

#[fukulow_test::test]
async fn both_tables_reject_foreign_keys(pool: PgPool) {
    use crate::database::organization as scoped;
    let f = Fixture::new(pool).await;
    let local_message = id(&f.post(f.public, "local row").await);
    let foreign = organization(&f.pools.admin).await;
    let foreign_member = Uuid::new_v4();
    let foreign_token = member(&f.pools.admin, foreign, foreign_member).await;
    let foreign_channel = Uuid::new_v4();
    channel(
        &f.pools.admin,
        foreign,
        foreign_channel,
        foreign_member,
        false,
    )
    .await;
    let foreign_message = id(&sent(
        &f.app,
        &foreign_token,
        foreign_channel,
        input(Uuid::new_v4(), "foreign row"),
    )
    .await);
    let wrong_channel = f.channel(false).await;
    for (table, sql, actor, channel, message) in [
        (
            "saved_message_owners",
            "INSERT INTO saved_message_owners (organization_id,member_id) VALUES ($1,$2)",
            foreign_member,
            f.public,
            local_message,
        ),
        (
            "saved_messages",
            "INSERT INTO saved_messages (organization_id,member_id,channel_id,message_id) VALUES ($1,$2,$3,$4)",
            foreign_member,
            f.public,
            local_message,
        ),
        (
            "saved_messages",
            "INSERT INTO saved_messages (organization_id,member_id,channel_id,message_id) VALUES ($1,$2,$3,$4)",
            f.author,
            foreign_channel,
            foreign_message,
        ),
        (
            "saved_messages",
            "INSERT INTO saved_messages (organization_id,member_id,channel_id,message_id) VALUES ($1,$2,$3,$4)",
            f.author,
            wrong_channel,
            local_message,
        ),
    ] {
        let failure = scoped(&f.pools.app, f.org, async |tx| {
            let mut query = sqlx::query(sql).bind(f.org).bind(actor);
            if table == "saved_messages" {
                query = query.bind(channel).bind(message);
            }
            query.execute(tx).await
        })
        .await
        .unwrap_err();
        assert_eq!(
            failure.as_database_error().unwrap().code().as_deref(),
            Some("23503"),
            "{table}: {failure}"
        );
    }
    assert!(f.rows(f.author).await.is_empty());
    f.save(&f.token, f.public, local_message).await;
    no_content(
        call(
            &f.app,
            "PUT",
            &target(foreign, foreign_channel, foreign_message),
            &foreign_token,
        )
        .await,
    )
    .await;
    f.view(&f.token, &[local_message], 0).await;
}
