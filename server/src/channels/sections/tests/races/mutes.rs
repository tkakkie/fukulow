use super::*;
use crate::channels::sections::tests::mutes::{dm, grant, layout_as, mute_as, mute_path, stored};

#[fukulow_test::test]
async fn mute_grant_commit_order(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let channel = f.channel("Private", "private").await;
    for remove_first in [true, false] {
        let target = Uuid::new_v4();
        let token = member(&f.pools.admin, f.owner.org, target, "guest").await;
        let revocation = format!("/channels/{channel}/members/{target}");
        grant(&f, channel, target).await;
        let (event, table) = if remove_first {
            ("DELETE", "channel_members")
        } else {
            ("INSERT", "channel_mutes")
        };
        let blocker = pause(&f, event, table).await;
        let spawn_mute = || {
            let (app, uri, token) = (
                f.app.clone(),
                path(f.owner.org, &mute_path(channel)),
                token.clone(),
            );
            tokio::spawn(async move { raw(&app, "PUT", &uri, &token, None, String::new()).await })
        };
        let spawn_remove = || spawn(&f, "DELETE", &revocation, &f.token, Value::Null);
        let (muting, removing) = if remove_first {
            let removing = spawn_remove();
            wait_blocked(&f, "DELETE FROM channel_members%").await;
            let muting = spawn_mute();
            wait_blocked(&f, ORG_SHARE).await;
            (muting, removing)
        } else {
            let muting = spawn_mute();
            wait_blocked(&f, "INSERT INTO channel_mutes%").await;
            let removing = spawn_remove();
            wait_blocked(&f, ORG_EXCLUSIVE).await;
            (muting, removing)
        };
        blocker.commit().await.unwrap();
        expected(joined(removing).await, StatusCode::NO_CONTENT).await;
        let response = joined(muting).await;
        if remove_first {
            denied(response, StatusCode::NOT_FOUND, "channel not found").await;
        } else {
            expected(response, StatusCode::NO_CONTENT).await;
        }
        let layout = layout_as(&f, &token).await;
        assert_eq!(layout["muted_channel_ids"], json!([]));
        assert_eq!(layout["generation"], if remove_first { "0" } else { "1" });
        assert_eq!(
            stored(&f, target).await,
            if remove_first { vec![] } else { vec![channel] }
        );
        unpause(&f, table).await;
        grant(&f, channel, target).await;
        expected(
            mute_as(&f, "PUT", channel, &token).await,
            StatusCode::NO_CONTENT,
        )
        .await;
        assert_eq!(
            layout_as(&f, &token).await["muted_channel_ids"],
            json!([channel])
        );
        assert_eq!(layout_as(&f, &token).await["generation"], "1");
    }
}

#[fukulow_test::test]
async fn mute_denials_before_layout_lock(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let active = f.channel("Active", "public").await;
    let archived = f.channel("Archived", "public").await;
    let dm = dm(&f).await;
    f.create(Uuid::new_v4(), "Layout").await;
    expected(
        f.send(
            "PATCH",
            &format!("/channels/{archived}"),
            json!({"archived":true}),
        )
        .await,
        StatusCode::NO_CONTENT,
    )
    .await;

    let mut block = f.pools.admin.begin().await.unwrap();
    lock_layout_for_test(&f, &mut block).await;
    for method in ["PUT", "DELETE"] {
        for (target, status, error) in [
            (Uuid::new_v4(), StatusCode::NOT_FOUND, "channel not found"),
            (dm, StatusCode::BAD_REQUEST, "dm_channel_fixed"),
            (archived, StatusCode::CONFLICT, "channel_archived"),
        ] {
            let response = tokio::time::timeout(
                Duration::from_secs(2),
                mute_as(&f, method, target, &f.token),
            )
            .await
            .unwrap();
            denied(response, status, error).await;
        }
    }
    let response = mute_as(&f, "PUT", active, &f.token).await;
    assert!(!response.headers().contains_key(header::RETRY_AFTER));
    denied(response, StatusCode::SERVICE_UNAVAILABLE, "lock_contention").await;
    assert_eq!(f.get(SECTIONS).await["generation"], "1");
    assert!(stored(&f, f.owner.member).await.is_empty());
    block.commit().await.unwrap();
    expected(
        mute_as(&f, "PUT", active, &f.token).await,
        StatusCode::NO_CONTENT,
    )
    .await;
}

async fn lock_layout_for_test(f: &Fixture, tx: &mut PgConnection) {
    sqlx::query("SELECT generation FROM member_section_generations WHERE organization_id=$1 AND member_id=$2 FOR UPDATE")
        .bind(f.owner.org).bind(f.owner.member).fetch_one(tx).await.unwrap();
}
