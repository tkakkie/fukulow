use super::*;
use crate::test_support::{Blocked, Count, wait_blocked};
use std::time::Duration;

async fn guest_fixture(pool: &PgPool) -> (Router, Uuid, Uuid, String, Uuid, String) {
    let (app, org, _, channel, owner) = fixture(pool).await;
    let viewer = Uuid::new_v4();
    let token = member(pool, org, viewer).await;
    roles::role(pool, org, viewer, "guest").await;
    post(&app, &owner, channel, Some("Topic")).await;
    (app, org, channel, owner, viewer, token)
}

async fn assert_unread(app: &Router, token: &str, baseline: i64, unread: i64) {
    let list = channels(app, token).await;
    let entry = &list["channels"][0];
    assert_eq!(entry["read_seq"], baseline);
    assert_eq!(entry["unread_count"], unread);
}

async fn mark_response(app: &Router, token: &str, channel: Uuid, seq: i64) -> Response {
    request(
        app,
        "PUT",
        &format!("/api/v1/channels/{channel}/read"),
        token,
        json!({"read_seq":seq}),
    )
    .await
}

async fn assert_hidden(app: &Router, token: &str, channel: Uuid) {
    let (list, mark) = tokio::join!(
        channels(app, token),
        mark_response(app, token, channel, i64::MAX)
    );
    assert_eq!(list["channels"], json!([]));
    assert_eq!(mark.status(), StatusCode::NOT_FOUND);
}

#[fukulow_test::test]
async fn grant_first_commit_and_rollback(pool: PgPool) {
    for commit in [true, false] {
        let (app, org, channel, owner, viewer, token) = guest_fixture(&pool).await;
        let runtime = crate::test_app_pool(pool.clone()).await;
        let mut change = scope(&runtime, org).await;
        grant(&mut change, org, channel, viewer).await;
        let send_app = app.clone();
        let send_owner = owner.clone();
        let pending =
            tokio::spawn(async move { post(&send_app, &send_owner, channel, Some("Topic")).await });
        super::super::concurrency::waiting(&pool, "%135%").await;
        assert_hidden(&app, &token, channel).await;
        if commit {
            change.commit().await.unwrap();
        } else {
            change.rollback().await.unwrap();
        }
        assert_eq!(pending.await.unwrap()["created_seq"], 2);
        let baseline = if commit {
            assert_unread(&app, &token, 1, 1).await;
            1
        } else {
            assert!(positions(&pool, org, channel, viewer).await.is_empty());
            assert_hidden(&app, &token, channel).await;
            let mut retry = scope(&runtime, org).await;
            grant(&mut retry, org, channel, viewer).await;
            retry.commit().await.unwrap();
            assert_unread(&app, &token, 2, 0).await;
            post(&app, &owner, channel, Some("Topic")).await;
            2
        };
        let topic = topics(&app, &token, channel).await;
        assert_eq!(topic["topics"][0]["read_seq"], baseline);
        assert_eq!(topic["topics"][0]["unread_count"], 1);
        let topic_id = topic["topics"][0]["id"].as_str().unwrap();
        mark(&app, &token, channel, Some(topic_id), i64::MAX).await;
        assert_unread(&app, &token, baseline, 0).await;
        recount(&pool, org).await;
    }
}

#[fukulow_test::test]
async fn send_first_commit_and_rollback(pool: PgPool) {
    for commit in [true, false] {
        let (app, org, channel, owner, viewer, token) = guest_fixture(&pool).await;
        let key = Uuid::new_v4();
        let ambiguous = ambiguous_commit(key);
        assert_eq!(
            send(
                &app,
                &owner,
                channel,
                json!({"client_message_id":key,"body":"Pending","topic_name":"Topic"})
            )
            .await
            .status(),
            StatusCode::INTERNAL_SERVER_ERROR,
        );
        let pending = ambiguous.await.unwrap();
        let runtime = crate::test_app_pool(pool.clone()).await;
        let granting = tokio::spawn(async move {
            let mut change = scope(&runtime, org).await;
            grant(&mut change, org, channel, viewer).await;
            change.commit().await.unwrap();
        });
        super::super::concurrency::waiting(&pool, "INSERT INTO channel_members%").await;
        assert_hidden(&app, &token, channel).await;
        if commit {
            pending.commit().await.unwrap();
        } else {
            pending.rollback().await.unwrap();
        }
        granting.await.unwrap();

        let baseline = if commit { 2 } else { 1 };
        assert_unread(&app, &token, baseline, 0).await;
        assert!(
            positions(&pool, org, channel, viewer)
                .await
                .iter()
                .all(|row| row["read_seq"] == baseline && row["read_own_ordinal"] == 0)
        );
        assert_eq!(
            post(&app, &owner, channel, Some("Topic")).await["created_seq"],
            baseline + 1
        );
        assert_unread(&app, &token, baseline, 1).await;
        assert_eq!(
            mark(&app, &token, channel, None, i64::MAX).await["read_seq"],
            baseline + 1
        );
        assert_unread(&app, &token, baseline + 1, 1).await;
        recount(&pool, org).await;
    }
}

async fn grant_id(pool: &PgPool, org: Uuid, channel: Uuid, member: Uuid) -> Uuid {
    sqlx::query_scalar("SELECT grant_id FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3")
        .bind(org).bind(channel).bind(member).fetch_one(pool).await.unwrap()
}

#[fukulow_test::test]
async fn revoke_regrant_fences_lifetimes(pool: PgPool) {
    for revoke_first in [false, true] {
        for commit in [false, true] {
            let (app, org, channel, owner, viewer, token) = guest_fixture(&pool).await;
            let runtime = crate::test_app_pool(pool.clone()).await;
            let mut initial = scope(&runtime, org).await;
            grant(&mut initial, org, channel, viewer).await;
            initial.commit().await.unwrap();
            let initial = positions(&pool, org, channel, viewer).await;
            let old_grant = grant_id(&pool, org, channel, viewer).await;
            let other = channels(&app, &owner).await["channels"][0]["read_seq"].clone();
            let gate = super::super::super::history::pause_after_watermark(channel);
            let old_mark = {
                let (app, token) = (app.clone(), token.clone());
                tokio::spawn(async move { mark_response(&app, &token, channel, i64::MAX).await })
            };
            gate.entered().await;

            let mut first = scope(&runtime, org).await;
            if revoke_first {
                revoke(&mut first, org, channel, viewer).await;
            } else {
                grant(&mut first, org, channel, viewer).await;
            }
            let (allow_second_commit, second_can_commit) = tokio::sync::oneshot::channel();
            let (second_written, wrote) = tokio::sync::oneshot::channel();
            let second = {
                let runtime = runtime.clone();
                tokio::spawn(async move {
                    let mut second = scope(&runtime, org).await;
                    if revoke_first {
                        grant(&mut second, org, channel, viewer).await;
                    } else {
                        revoke(&mut second, org, channel, viewer).await;
                    }
                    second_written.send(()).unwrap();
                    second_can_commit.await.unwrap();
                    second.commit().await.unwrap();
                })
            };
            let statement = if revoke_first {
                "INSERT INTO channel_members%"
            } else {
                "DELETE FROM channel_members%"
            };
            wait_blocked(
                &pool,
                Blocked::LockQuery(statement),
                Count::AtLeast(1),
                Duration::from_secs(3),
            )
            .await;
            if commit {
                first.commit().await.unwrap();
            } else {
                first.rollback().await.unwrap();
            }
            tokio::time::timeout(Duration::from_secs(3), wrote)
                .await
                .unwrap()
                .unwrap();
            if revoke_first && commit {
                assert_hidden(&app, &token, channel).await;
            }
            allow_second_commit.send(()).unwrap();
            second.await.unwrap();
            if revoke_first {
                assert_eq!(positions(&pool, org, channel, viewer).await, initial);
                assert_eq!(
                    grant_id(&pool, org, channel, viewer).await != old_grant,
                    commit
                );
                post(&app, &owner, channel, Some("Topic")).await;
                gate.release();
                let old = old_mark.await.unwrap();
                assert_eq!(old.status(), StatusCode::OK);
                assert_eq!(body(old).await["read_seq"], 1);
                assert_unread(&app, &token, 1, 1).await;
            } else {
                assert!(positions(&pool, org, channel, viewer).await.is_empty());
                assert_hidden(&app, &token, channel).await;
                post(&app, &owner, channel, Some("Topic")).await;
                let mut retry = scope(&runtime, org).await;
                grant(&mut retry, org, channel, viewer).await;
                retry.commit().await.unwrap();
                post(&app, &owner, channel, Some("Topic")).await;
                gate.release();
                let old = old_mark.await.unwrap();
                assert_eq!(old.status(), StatusCode::OK);
                assert_eq!(body(old).await["read_seq"], 2);
                assert_unread(&app, &token, 2, 1).await;
            }
            assert_eq!(
                channels(&app, &owner).await["channels"][0]["read_seq"],
                other
            );
            recount(&pool, org).await;
        }
    }
}
