use super::{roles, *};
use sqlx::{PgConnection, Postgres, Transaction};

mod denials;
mod races;
mod sql;

async fn scope(pool: &PgPool, org: Uuid) -> Transaction<'static, Postgres> {
    let mut tx = pool.begin().await.unwrap();
    crate::database::set_organization(&mut tx, org)
        .await
        .unwrap();
    tx
}

async fn set_visibility(conn: &mut PgConnection, org: Uuid, channel: Uuid, visibility: &str) {
    sqlx::query("UPDATE channels SET visibility=$3 WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(channel)
        .bind(visibility)
        .execute(conn)
        .await
        .unwrap();
}

async fn grant(conn: &mut PgConnection, org: Uuid, channel: Uuid, member: Uuid) {
    sqlx::query(
        "INSERT INTO channel_members (organization_id,channel_id,member_id,membership_revision)
         SELECT $1,$2,id,membership_revision FROM users WHERE organization_id=$1 AND id=$3
         ON CONFLICT (organization_id,channel_id,member_id) DO UPDATE
         SET membership_revision=EXCLUDED.membership_revision",
    )
    .bind(org)
    .bind(channel)
    .bind(member)
    .execute(conn)
    .await
    .unwrap();
}

async fn revoke(conn: &mut PgConnection, org: Uuid, channel: Uuid, member: Uuid) {
    sqlx::query(
        "DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3",
    )
    .bind(org)
    .bind(channel)
    .bind(member)
    .execute(conn)
    .await
    .unwrap();
}

async fn recount(pool: &PgPool, org: Uuid) {
    let differences: Vec<Value> =
        sqlx::query_scalar("SELECT to_jsonb(d) FROM message_counts_check($1) d")
            .bind(org)
            .fetch_all(pool)
            .await
            .unwrap();
    assert!(differences.is_empty(), "{differences:?}");
}

async fn positions<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    org: Uuid,
    channel: Uuid,
    member: Uuid,
) -> Vec<Value> {
    sqlx::query_scalar(
        "SELECT to_jsonb(p) FROM channel_read_positions p
         WHERE (organization_id, channel_id, member_id) = ($1, $2, $3)
         UNION ALL
         SELECT to_jsonb(p) FROM topic_read_positions p
         WHERE (organization_id, channel_id, member_id) = ($1, $2, $3)
         ORDER BY 1",
    )
    .bind(org)
    .bind(channel)
    .bind(member)
    .fetch_all(executor)
    .await
    .unwrap()
}

async fn mention(app: &Router, token: &str, channel: Uuid, target: Uuid, topic: &str) -> Value {
    let sent = sent(
        app,
        token,
        channel,
        json!({
            "client_message_id": Uuid::new_v4(),
            "body": format!("@{{member:{target}}}"),
            "topic_name": topic,
        }),
    )
    .await;
    assert_eq!(sent["mentions"][0]["member_id"], json!(target));
    sent
}

async fn move_to(app: &Router, owner: &str, channel: Uuid, message: &Value, dest: &str) -> i64 {
    let response = request(
        app,
        "POST",
        &format!("/api/v1/channels/{channel}/messages/{}/move", message["id"].as_str().unwrap()),
        owner,
        json!({"operation_id": Uuid::new_v4(), "expected_version": message["version"], "topic_name": dest}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    body(response).await["move_seq"].as_i64().unwrap()
}

#[fukulow_test::test(migrations = false)]
async fn access_ordinals_match_recount(pool: PgPool) {
    let mut previous = sqlx::migrate!();
    previous
        .migrations
        .to_mut()
        .retain(|m| m.version < 202612030001);
    previous.run(&pool).await.unwrap();
    let (app, org, owner_id, channel, owner) = fixture(&pool).await;
    roles::role(&pool, org, owner_id, "owner").await;
    let viewer_id = Uuid::new_v4();
    let viewer = member(&pool, org, viewer_id).await;
    let peer_id = Uuid::new_v4();
    let peer = member(&pool, org, peer_id).await;
    roles::grant(&pool, org, channel, owner_id).await;
    roles::grant(&pool, org, channel, peer_id).await;
    let main = post(&app, &viewer, channel, None).await;
    let old_topic = post(&app, &viewer, channel, Some("Emptied")).await;
    let seen = mention(&app, &owner, channel, viewer_id, "Tombstones").await;
    let old_id = old_topic["topic_id"].as_str().unwrap();
    mark(&app, &peer, channel, Some(old_id), 3).await;
    let before = positions(&pool, org, channel, peer_id).await;
    // Restart the app pool so the test harness reapplies the deploy grants after migration.
    crate::test_app_pool(pool.clone()).await.close().await;
    sqlx::migrate!().run(&pool).await.unwrap();
    let app = router(&pool).await;
    assert_eq!(positions(&pool, org, channel, peer_id).await, before);

    let moved_at = move_to(&app, &owner, channel, &old_topic, "Destination").await;
    assert!(moved_at > 3);
    sqlx::query("UPDATE messages SET deleted=true WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(seen["id"].as_str().unwrap().parse::<Uuid>().unwrap())
        .execute(&pool)
        .await
        .unwrap();

    let runtime = crate::test_app_pool(pool.clone()).await;
    let mut change = scope(&runtime, org).await;
    set_visibility(&mut change, org, channel, "private").await;
    change.commit().await.unwrap();
    assert!(positions(&pool, org, channel, viewer_id).await.is_empty());
    let mut change = scope(&runtime, org).await;
    set_visibility(&mut change, org, channel, "public").await;
    change.commit().await.unwrap();

    let admitted = positions(&pool, org, channel, viewer_id).await;
    assert_eq!(admitted.len(), 4);
    for row in &admitted {
        assert_eq!(row["read_seq"], moved_at);
    }
    assert!(admitted.iter().any(|row| row["topic_id"] == old_id
        && row["read_ordinal"] == 1
        && row["read_own_ordinal"] == 1));
    assert!(
        admitted
            .iter()
            .any(|row| row["initial_seq"] == moved_at && row["read_own_ordinal"] == 1)
    );
    assert_eq!(positions(&pool, org, channel, peer_id).await, before);
    assert_eq!(
        channels(&app, &viewer).await["channels"][0]["unread_count"],
        0
    );
    recount(&pool, org).await;

    let revived = mention(&app, &owner, channel, viewer_id, "Emptied").await;
    assert_eq!(revived["topic_id"], old_id);
    let later = post(&app, &owner, channel, Some("Later")).await;
    let interim = channels(&app, &viewer).await;
    assert_eq!(interim["channels"][0]["unread_count"], 2);
    assert_eq!(interim["channels"][0]["mention_unread_count"], 1);
    mark(&app, &viewer, channel, Some(old_id), i64::MAX).await;
    assert_eq!(
        channels(&app, &viewer).await["channels"][0]["read_seq"],
        moved_at
    );
    let later_id = later["topic_id"].as_str().unwrap();
    assert!(
        topics(&app, &viewer, channel).await["topics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["id"] == later_id
                && entry["read_seq"] == moved_at
                && entry["unread_count"] == 1)
    );
    recount(&pool, org).await;

    let mut change = scope(&runtime, org).await;
    let newcomer = Uuid::new_v4();
    sqlx::query("INSERT INTO accounts (id,email,password_hash) VALUES ($1,$2,'unused')")
        .bind(newcomer)
        .bind(format!("{newcomer}@example.com"))
        .execute(&mut *change)
        .await
        .unwrap();
    sqlx::query("INSERT INTO users (organization_id,id,account_id,name,role) VALUES ($1,$2,$2,'New member','member')")
        .bind(org).bind(newcomer).execute(&mut *change).await.unwrap();
    change.commit().await.unwrap();
    assert_eq!(positions(&pool, org, channel, newcomer).await.len(), 5);
    recount(&pool, org).await;

    let mut change = scope(&runtime, org).await;
    grant(&mut change, org, channel, viewer_id).await;
    sqlx::query("UPDATE users SET role='guest' WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(viewer_id)
        .execute(&mut *change)
        .await
        .unwrap();
    change.commit().await.unwrap();
    let continuous = positions(&pool, org, channel, viewer_id).await;
    assert_eq!(continuous.len(), 4);
    for archived in [true, false] {
        let response = request(
            &app,
            "PATCH",
            &format!("/api/v1/channels/{channel}"),
            &owner,
            json!({"archived": archived}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(positions(&pool, org, channel, viewer_id).await, continuous);
    }
    let mut change = scope(&runtime, org).await;
    set_visibility(&mut change, org, channel, "private").await;
    grant(&mut change, org, channel, viewer_id).await;
    change.commit().await.unwrap();
    assert_eq!(positions(&pool, org, channel, viewer_id).await, continuous);
    let mut change = scope(&runtime, org).await;
    revoke(&mut change, org, channel, viewer_id).await;
    change.commit().await.unwrap();
    assert!(positions(&pool, org, channel, viewer_id).await.is_empty());
    let mut change = scope(&runtime, org).await;
    grant(&mut change, org, channel, viewer_id).await;
    change.commit().await.unwrap();
    assert_eq!(positions(&pool, org, channel, viewer_id).await.len(), 5);
    recount(&pool, org).await;

    let mut change = scope(&runtime, org).await;
    set_visibility(&mut change, org, channel, "public").await;
    sqlx::query("UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(viewer_id)
        .execute(&mut *change)
        .await
        .unwrap();
    change.commit().await.unwrap();
    assert!(positions(&pool, org, channel, viewer_id).await.is_empty());
    let new_frontier = post(&app, &owner, channel, None).await["created_seq"].clone();
    let mut change = scope(&runtime, org).await;
    sqlx::query(
        "UPDATE users SET deactivated_at=NULL, role='member' WHERE organization_id=$1 AND id=$2",
    )
    .bind(org)
    .bind(viewer_id)
    .execute(&mut *change)
    .await
    .unwrap();
    change.commit().await.unwrap();
    let reactivated = positions(&pool, org, channel, viewer_id).await;
    assert_eq!(reactivated.len(), 5);
    assert!(
        reactivated
            .iter()
            .all(|row| row["read_seq"] == new_frontier)
    );
    assert_eq!(main["created_seq"], 1);
    recount(&pool, org).await;
}
