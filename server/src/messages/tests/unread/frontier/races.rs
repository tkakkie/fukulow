use super::*;
use crate::test_support::{Blocked, Count, Gate, wait_blocked};
use std::sync::Arc;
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

async fn grant_id<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    org: Uuid,
    channel: Uuid,
    member: Uuid,
) -> Uuid {
    sqlx::query_scalar("SELECT grant_id FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3")
        .bind(org).bind(channel).bind(member).fetch_one(executor).await.unwrap()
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

#[fukulow_test::test]
async fn duplicate_grant_preserves_positions(pool: PgPool) {
    let (app, org, channel, owner, viewer, token) = guest_fixture(&pool).await;
    let runtime = crate::test_app_pool(pool.clone()).await;
    let mut initial = scope(&runtime, org).await;
    grant(&mut initial, org, channel, viewer).await;
    initial.commit().await.unwrap();
    let main = post(&app, &owner, channel, None).await;
    let topic = post(&app, &owner, channel, Some("Topic")).await;
    assert_eq!(main["created_seq"], 2);
    assert_eq!(topic["created_seq"], 3);
    assert_eq!(mark(&app, &token, channel, None, 2).await["read_seq"], 2);
    assert_eq!(
        mark(&app, &token, channel, topic["topic_id"].as_str(), 3).await["read_seq"],
        3
    );
    let marked = positions(&pool, org, channel, viewer).await;
    assert_eq!(marked.len(), 2);
    let current = grant_id(&pool, org, channel, viewer).await;

    let mut duplicate = scope(&runtime, org).await;
    grant(&mut duplicate, org, channel, viewer).await;
    let gate = Arc::new(Gate::<()>::default());
    let removal = {
        let gate = gate.clone();
        tokio::spawn(async move {
            let mut removal = scope(&runtime, org).await;
            revoke(&mut removal, org, channel, viewer).await;
            gate.pause().await;
            removal.commit().await.unwrap();
        })
    };
    wait_blocked(
        &pool,
        Blocked::LockQuery("DELETE FROM channel_members%"),
        Count::AtLeast(1),
        Duration::from_secs(3),
    )
    .await;
    assert_eq!(
        grant_id(&mut *duplicate, org, channel, viewer).await,
        current
    );
    assert_eq!(
        positions(&mut *duplicate, org, channel, viewer).await,
        marked
    );
    duplicate.commit().await.unwrap();

    gate.entered().await;
    assert_eq!(grant_id(&pool, org, channel, viewer).await, current);
    assert_eq!(positions(&pool, org, channel, viewer).await, marked);
    gate.release();
    removal.await.unwrap();
    assert!(positions(&pool, org, channel, viewer).await.is_empty());
    assert_hidden(&app, &token, channel).await;
}

#[fukulow_test::test]
async fn replacement_grant_retries_after_rollback(pool: PgPool) {
    let (app, org, channel, owner, viewer, token) = guest_fixture(&pool).await;
    let runtime = crate::test_app_pool(pool.clone()).await;
    let mut initial = scope(&runtime, org).await;
    grant(&mut initial, org, channel, viewer).await;
    initial.commit().await.unwrap();
    let old_grant = grant_id(&pool, org, channel, viewer).await;
    let old_positions = positions(&pool, org, channel, viewer).await;
    assert_eq!(old_positions.len(), 2);

    let mut removal = scope(&runtime, org).await;
    revoke(&mut removal, org, channel, viewer).await;
    let replacement = {
        let runtime = runtime.clone();
        tokio::spawn(async move {
            let mut replacement = scope(&runtime, org).await;
            grant(&mut replacement, org, channel, viewer).await;
            replacement
        })
    };
    wait_blocked(
        &pool,
        Blocked::LockQuery("INSERT INTO channel_members%"),
        Count::AtLeast(1),
        Duration::from_secs(3),
    )
    .await;
    removal.commit().await.unwrap();
    let mut replacement = replacement.await.unwrap();
    let discarded_grant = grant_id(&mut *replacement, org, channel, viewer).await;
    assert_ne!(discarded_grant, old_grant);
    assert_eq!(
        positions(&mut *replacement, org, channel, viewer).await,
        old_positions
    );
    assert_hidden(&app, &token, channel).await;
    replacement.rollback().await.unwrap();

    assert!(positions(&pool, org, channel, viewer).await.is_empty());
    assert_hidden(&app, &token, channel).await;
    let next = post(&app, &owner, channel, Some("Topic")).await;
    assert_eq!(next["created_seq"], 2);
    let mut retry = scope(&runtime, org).await;
    grant(&mut retry, org, channel, viewer).await;
    retry.commit().await.unwrap();
    let retried_grant = grant_id(&pool, org, channel, viewer).await;
    assert_ne!(retried_grant, old_grant);
    assert_ne!(retried_grant, discarded_grant);
    let mut expected = old_positions;
    for row in &mut expected {
        row["read_seq"] = json!(2);
        row["read_ordinal"] = json!(2);
        if row.get("initial_seq").is_some() {
            row["initial_seq"] = json!(2);
            // Both Messages belong to the Topic, so the main ordinal stays zero.
            row["read_ordinal"] = json!(0);
        }
    }
    assert_eq!(positions(&pool, org, channel, viewer).await, expected);
    assert_unread(&app, &token, 2, 0).await;
    let page = topics(&app, &token, channel).await;
    assert_eq!(page["topics"][0]["read_seq"], 2);
    assert_eq!(page["topics"][0]["unread_count"], 0);
}

#[fukulow_test::test]
async fn paused_topic_mark_respects_regrant(pool: PgPool) {
    for later_topic in [true, false] {
        let (app, org, channel, owner, viewer, token) = guest_fixture(&pool).await;
        let runtime = crate::test_app_pool(pool.clone()).await;
        let seed = || async {
            let topic = post(&app, &owner, channel, Some("Later Topic")).await;
            assert_eq!(topic["created_seq"], 2);
            topic
        };
        let before_grant = if later_topic {
            None
        } else {
            let topic = seed().await;
            assert_eq!(post(&app, &owner, channel, None).await["created_seq"], 3);
            Some(topic)
        };
        let mut initial = scope(&runtime, org).await;
        grant(&mut initial, org, channel, viewer).await;
        initial.commit().await.unwrap();
        let old_grant = grant_id(&pool, org, channel, viewer).await;
        let topic_message = match before_grant {
            Some(topic) => topic,
            None => {
                let topic = seed().await;
                let positions = positions(&pool, org, channel, viewer).await;
                assert_eq!(positions.len(), 2);
                assert!(
                    positions
                        .iter()
                        .all(|row| row["topic_id"] != topic["topic_id"])
                );
                assert_eq!(
                    mark(&app, &token, channel, topic["topic_id"].as_str(), 2).await["read_seq"],
                    2
                );
                assert_eq!(post(&app, &owner, channel, None).await["created_seq"], 3);
                topic
            }
        };
        let topic = topic_message["topic_id"].as_str().unwrap();
        let before_loss = positions(&pool, org, channel, viewer).await;
        assert_eq!(before_loss.len(), 3);
        assert_eq!(channels(&app, &token).await["channels"][0]["as_of_seq"], 3);
        let gate = super::super::super::history::pause_after_watermark(channel);
        let old_mark = {
            let (app, token, topic) = (app.clone(), token.clone(), topic.to_owned());
            tokio::spawn(async move { mark(&app, &token, channel, Some(&topic), i64::MAX).await })
        };
        gate.entered().await;
        let mut removal = scope(&runtime, org).await;
        revoke(&mut removal, org, channel, viewer).await;
        removal.commit().await.unwrap();
        assert!(positions(&pool, org, channel, viewer).await.is_empty());
        assert_hidden(&app, &token, channel).await;
        let mut replacement = scope(&runtime, org).await;
        grant(&mut replacement, org, channel, viewer).await;
        replacement.commit().await.unwrap();
        assert_ne!(grant_id(&pool, org, channel, viewer).await, old_grant);
        let baseline = positions(&pool, org, channel, viewer).await;
        assert_eq!(baseline.len(), 3);
        assert!(baseline.iter().all(|row| row["read_seq"] == 3));
        if !later_topic {
            assert_eq!(baseline, before_loss);
        }
        assert_eq!(
            post(&app, &owner, channel, Some("Later Topic")).await["created_seq"],
            4
        );

        gate.release();
        assert_eq!(old_mark.await.unwrap()["read_seq"], 3);
        assert_eq!(positions(&pool, org, channel, viewer).await, baseline);
        assert_unread(&app, &token, 3, 1).await;
        let page = topics(&app, &token, channel).await;
        let row = page["topics"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == topic)
            .unwrap();
        assert_eq!(page["as_of_seq"], 4);
        assert_eq!(row["read_seq"], 3);
        assert_eq!(row["unread_count"], 1);
    }
}

#[fukulow_test::test]
async fn grant_send_exposes_complete_baseline(pool: PgPool) {
    for (grant_first, commit_first) in [(true, true), (true, false), (false, true), (false, false)]
    {
        let (app, org, channel, owner, viewer, token) = guest_fixture(&pool).await;
        post(&app, &owner, channel, None).await;
        let topic = post(&app, &owner, channel, Some("Topic")).await;
        let other = post(&app, &owner, channel, Some("Other")).await;
        assert_eq!(post(&app, &owner, channel, None).await["created_seq"], 5);

        let runtime = crate::test_app_pool(pool.clone()).await;
        let assert_no_projection = || async {
            assert_hidden(&app, &token, channel).await;
            let response = request(
                &app,
                "GET",
                &format!("/api/v1/channels/{channel}/topics"),
                &token,
                Value::Null,
            )
            .await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
        };
        if grant_first {
            let mut granting = scope(&runtime, org).await;
            grant(&mut granting, org, channel, viewer).await;
            let sending = {
                let (app, owner) = (app.clone(), owner.clone());
                tokio::spawn(async move { post(&app, &owner, channel, Some("Topic")).await })
            };
            super::super::concurrency::waiting(&pool, "%135%").await;
            assert_no_projection().await;
            if commit_first {
                granting.commit().await.unwrap();
                assert_eq!(sending.await.unwrap()["created_seq"], 6);
            } else {
                granting.rollback().await.unwrap();
                assert_eq!(sending.await.unwrap()["created_seq"], 6);
                assert!(positions(&pool, org, channel, viewer).await.is_empty());
                assert_no_projection().await;
                let mut retry = scope(&runtime, org).await;
                grant(&mut retry, org, channel, viewer).await;
                retry.commit().await.unwrap();
            }
        } else {
            let key = Uuid::new_v4();
            let pending = ambiguous_commit(key);
            assert_eq!(
                send(
                    &app,
                    &owner,
                    channel,
                    json!({"client_message_id":key,"body":"Pending","topic_name":"Topic"})
                )
                .await
                .status(),
                StatusCode::INTERNAL_SERVER_ERROR
            );
            let sending = pending.await.unwrap();
            let gate = Arc::new(Gate::<()>::default());
            let granting = {
                let gate = gate.clone();
                tokio::spawn(async move {
                    let mut granting = scope(&runtime, org).await;
                    grant(&mut granting, org, channel, viewer).await;
                    gate.pause().await;
                    granting.commit().await.unwrap();
                })
            };
            super::super::concurrency::waiting(&pool, "INSERT INTO channel_members%").await;
            assert_no_projection().await;
            if commit_first {
                sending.commit().await.unwrap();
            } else {
                sending.rollback().await.unwrap();
            }
            gate.entered().await;
            assert_no_projection().await;
            gate.release();
            granting.await.unwrap();
        }

        let watermark = 5 + i64::from(grant_first || commit_first);
        let unread = i64::from(grant_first && commit_first);
        let baseline = watermark - unread;
        let list = channels(&app, &token).await;
        let entries = list["channels"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        let entry = &entries[0];
        assert_eq!(entry["id"], json!(channel));
        assert_eq!(entry["as_of_seq"], watermark);
        assert_eq!(entry["read_seq"], baseline);
        assert_eq!(entry["main_unread_count"], 0);
        assert_eq!(entry["unread_count"], unread);
        assert_eq!(entry["mention_unread_count"], 0);

        let page = topics(&app, &token, channel).await;
        assert_eq!(page["as_of_seq"], watermark);
        let topics = page["topics"].as_array().unwrap();
        assert_eq!(topics.len(), 2);
        let rows = positions(&pool, org, channel, viewer).await;
        assert_eq!(rows.len(), 3);
        let main = rows
            .iter()
            .find(|row| row.get("topic_id").is_none())
            .unwrap();
        assert_eq!(main["initial_seq"], baseline);
        assert_eq!(main["read_seq"], baseline);
        assert_eq!(main["read_ordinal"], 2);
        assert_eq!(main["read_own_ordinal"], 0);
        let topic_ordinal = if baseline == 6 { 3 } else { 2 };
        for (message, ordinal, unread) in [(&topic, topic_ordinal, unread), (&other, 1, 0)] {
            let id = &message["topic_id"];
            let item = topics.iter().find(|item| &item["id"] == id).unwrap();
            assert_eq!(item["read_seq"], baseline);
            assert_eq!(item["unread_count"], unread);
            assert_eq!(item["mention_unread_count"], 0);
            let row = rows.iter().find(|row| &row["topic_id"] == id).unwrap();
            assert_eq!(row["read_seq"], baseline);
            assert_eq!(
                row["read_ordinal"], ordinal,
                "grant_first={grant_first}, commit_first={commit_first}, topic={id}"
            );
            assert_eq!(row["read_own_ordinal"], 0);
        }
    }
}
