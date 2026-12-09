use super::*;
use crate::test_support::{Blocked, Count, wait_blocked};
use std::time::Duration;

async fn blocked(pool: &PgPool, query: &str) {
    wait_blocked(
        pool,
        Blocked::LockQuery(query),
        Count::AtLeast(1),
        Duration::from_secs(4),
    )
    .await;
}

async fn barrier(pool: &PgPool) {
    blocked(pool, "%pg_advisory_xact_lock(hashtextextended%135)%").await;
}

fn post_task(
    app: &Router,
    token: &str,
    path: String,
    op: Value,
) -> tokio::task::JoinHandle<Response> {
    let (app, token) = (app.clone(), token.to_owned());
    tokio::spawn(async move { request(&app, "POST", &path, &token, op).await })
}

#[fukulow_test::test]
async fn edit_extracts_before_any_channel_lock_or_global_writer_permit(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let target = f.root().await;
    let op = intent(&target, "newneedle shared");
    let admission = f.state.message_delivery.admission();
    let available = admission.available_permits();
    let extraction =
        crate::messages::send::preparation::pause_preparation(uuid(&op["operation_id"]));
    let edit = spawn_edit(&f.app, &f.token, f.channel, &target, op);
    extraction.entered().await;
    assert_eq!(admission.available_permits(), available);
    let channel = sqlx::query(
        "SELECT id FROM channels WHERE organization_id=$1 AND id=$2 FOR NO KEY UPDATE NOWAIT",
    )
    .bind(f.org)
    .bind(f.channel)
    .fetch_one(&f.pool)
    .await;
    extraction.release();
    channel.unwrap();
    edited(edit.await.unwrap()).await;
}

#[fukulow_test::test]
async fn edit_in_flight_requests_pay_and_resolve_receipt_before_stale_version(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let limit = f.state.message_delivery.send_limiter.enforce();
    let sender = (f.org, f.actor);
    let mut second_state = AppState::for_test(f.pool.clone()).await;
    second_state.message_delivery.send_limiter = limit.clone();
    let second_app = enabled(second_state);
    for identical in [true, false] {
        limit.advance(Duration::from_secs(30));
        let target = f.root().await;
        let op = intent(&target, "replacement");
        let initial = limit.remaining(sender);
        let gate = pause_commit(uuid(&op["operation_id"]));
        let first = spawn_edit(&f.app, &f.token, f.channel, &target, op.clone());
        gate.entered().await;
        let second_op = if identical {
            op.clone()
        } else {
            intent(&target, "racing body")
        };
        let second = spawn_edit(&second_app, &f.token, f.channel, &target, second_op);
        barrier(&f.pool).await;
        assert_eq!(limit.remaining(sender), initial - 2);
        while limit.charge(sender).is_ok() {}
        error(
            f.edit(&target, &op).await,
            StatusCode::TOO_MANY_REQUESTS,
            "send_rate_limited",
        )
        .await;
        gate.release();
        let first = edited(first.await.unwrap()).await;
        if identical {
            assert_eq!(json!(edited(second.await.unwrap()).await), json!(first));
        } else {
            error(
                second.await.unwrap(),
                StatusCode::CONFLICT,
                "version_conflict",
            )
            .await;
        }
        assert_eq!(first.outcome_version, first.message.created_seq + 1);
        let state = f.snapshot().await;
        assert_eq!(state["counter"][0]["seq"], first.outcome_version);
        assert_eq!(
            state["log"].as_array().unwrap().len(),
            if identical { 1 } else { 2 }
        );
    }
}

#[fukulow_test::test]
async fn edit_delete_move_reply_and_reaction_serialize_in_both_orders(pool: PgPool) {
    for mutation in ["delete", "move", "reply", "reactions"] {
        let f = Fixture::new(pool.clone()).await;
        let other_app = enabled(AppState::for_test(f.pool.clone()).await);
        for edit_first in [true, false] {
            let root = f.root().await;
            let edit = intent(&root, "edited body");
            let other_key = Uuid::new_v4();
            let base = format!("/api/v1/channels/{}/messages", f.channel);
            let id = uuid(&root["id"]);
            let path = if mutation == "reply" {
                base
            } else {
                format!("{base}/{id}/{mutation}")
            };
            let competing = match mutation {
                "delete" => json!({"operation_id":other_key,"expected_version":root["version"]}),
                "move" => {
                    json!({"operation_id":other_key,"expected_version":root["version"],"topic_name":"Moved"})
                }
                "reply" => json!({"client_message_id":other_key,"reply_to":id,"body":"a Reply"}),
                "reactions" => {
                    json!({"operation_id":other_key,"member_id":f.actor,"emoji":"👍","present":true})
                }
                _ => unreachable!(),
            };
            let gate = pause_commit(if edit_first {
                uuid(&edit["operation_id"])
            } else {
                other_key
            });
            let (editing, competing) = if edit_first {
                let editing = spawn_edit(&f.app, &f.token, f.channel, &root, edit.clone());
                gate.entered().await;
                (editing, post_task(&other_app, &f.token, path, competing))
            } else {
                let competing = post_task(&f.app, &f.token, path, competing);
                gate.entered().await;
                (
                    spawn_edit(&other_app, &f.token, f.channel, &root, edit.clone()),
                    competing,
                )
            };
            barrier(&f.pool).await;
            gate.release();
            let first_seq = root["created_seq"].as_i64().unwrap();
            let competing = competing.await.unwrap();
            let editing = editing.await.unwrap();
            match (mutation, edit_first) {
                ("delete" | "move", true) => {
                    assert_eq!(edited(editing).await.outcome_version, first_seq + 1);
                    error(competing, StatusCode::CONFLICT, "version_conflict").await;
                }
                ("delete" | "move", false) => {
                    assert_eq!(competing.status(), StatusCode::OK);
                    let code = if mutation == "delete" {
                        "message_deleted"
                    } else {
                        "version_conflict"
                    };
                    error(editing, StatusCode::CONFLICT, code).await;
                }
                ("reply", _) => {
                    let edited = edited(editing).await;
                    assert_eq!(competing.status(), StatusCode::CREATED);
                    let reply = body(competing).await;
                    assert_eq!(reply["reply_to"], json!(id));
                    assert_eq!(reply["reply_root_id"], json!(id));
                    assert_eq!(
                        reply["created_seq"],
                        first_seq + if edit_first { 2 } else { 1 }
                    );
                    assert_eq!(
                        edited.outcome_version,
                        first_seq + if edit_first { 1 } else { 2 }
                    );
                }
                ("reactions", _) => {
                    assert_eq!(competing.status(), StatusCode::OK);
                    let edited = edited(editing).await;
                    assert_eq!(
                        edited.outcome_version,
                        first_seq + if edit_first { 1 } else { 2 }
                    );
                    let retry = super::edited(f.edit(&root, &edit).await).await;
                    let reactions_version = first_seq + if edit_first { 2 } else { 1 };
                    assert_eq!(retry.message.reactions_version, Some(reactions_version));
                    assert_eq!(
                        json!(retry.message)["reactions"],
                        json!([{"emoji":"👍","count":1}])
                    );
                    assert_eq!(json!(retry.message)["my_reactions"], json!(["👍"]));
                }
                _ => unreachable!(),
            }
        }
    }
}

#[fukulow_test::test]
async fn edit_holds_channel_and_grant_through_commit_and_paid_rechecks_deny_prior_loss(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    let limit = f.state.message_delivery.send_limiter.enforce();
    for revoke in [false, true] {
        for edit_first in [false, true] {
            let channel = f.private().await;
            let (actor, token) = f.member().await;
            f.grant(channel, actor, false).await;
            let root = f.post(&token, channel, "own Message").await;
            let op = intent(&root, "replacement");
            let key = uuid(&op["operation_id"]);
            let hold = if edit_first {
                pause_commit(key)
            } else {
                history::pause_edit_preflight(key)
            };
            let remaining = limit.remaining((f.org, actor));
            let mut queue = f.queue(channel).await;
            let editing = spawn_edit(&f.app, &token, channel, &root, op.clone());
            hold.entered().await;
            let pool = f.pool.clone();
            let org = f.org;
            let change = tokio::spawn(async move {
                if revoke {
                    sqlx::query("DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3")
                        .bind(org).bind(channel).bind(actor).execute(&pool).await.unwrap();
                } else {
                    sqlx::query(
                        "UPDATE channels SET archived_at=now() WHERE organization_id=$1 AND id=$2",
                    )
                    .bind(org)
                    .bind(channel)
                    .execute(&pool)
                    .await
                    .unwrap();
                }
            });
            if edit_first {
                blocked(
                    &f.pool,
                    if revoke {
                        "DELETE FROM channel_members%"
                    } else {
                        "UPDATE channels SET archived_at%"
                    },
                )
                .await;
                hold.release();
                edited(editing.await.unwrap()).await;
                change.await.unwrap();
            } else {
                change.await.unwrap();
                let before = f.snapshot().await;
                hold.release();
                let expected = if revoke {
                    (StatusCode::NOT_FOUND, "channel not found")
                } else {
                    (StatusCode::CONFLICT, "channel_archived")
                };
                error(editing.await.unwrap(), expected.0, expected.1).await;
                assert_eq!(f.snapshot().await, before);
                f.assert_quiet(&mut queue).await;
                if revoke {
                    f.grant(channel, actor, false).await;
                } else {
                    sqlx::query(
                        "UPDATE channels SET archived_at=NULL WHERE organization_id=$1 AND id=$2",
                    )
                    .bind(f.org)
                    .bind(channel)
                    .execute(&f.pool)
                    .await
                    .unwrap();
                }
                assert_eq!(limit.remaining((f.org, actor)), remaining - 1);
                edited(edit(&f.app, &token, channel, uuid(&root["id"]), op).await).await;
            }
        }
    }
}

#[fukulow_test::test]
async fn dm_edit_locks_peer_through_commit_including_for_unchanged_body(pool: PgPool) {
    let f = Fixture::new(pool).await;
    for changed in [true, false] {
        let (peer, _) = f.member().await;
        let dm = f.dm(peer).await;
        let root = f.post(&f.token, dm, "before peer loss").await;
        let replacement = if changed {
            "changed"
        } else {
            "before peer loss"
        };
        let op = intent(&root, replacement);
        let hold = pause_commit(uuid(&op["operation_id"]));
        let editing = spawn_edit(&f.app, &f.token, dm, &root, op.clone());
        hold.entered().await;
        let pool = f.pool.clone();
        let org = f.org;
        let removal = tokio::spawn(async move {
            sqlx::query("UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2")
                .bind(org)
                .bind(peer)
                .execute(&pool)
                .await
                .unwrap();
        });
        blocked(&f.pool, "UPDATE users SET deactivated_at%").await;
        hold.release();
        let first = edited(editing.await.unwrap()).await;
        removal.await.unwrap();
        let current = json!(first.message);
        let next = intent(&current, replacement);
        let before = f.snapshot().await;
        error(
            edit(&f.app, &f.token, dm, uuid(&root["id"]), next).await,
            StatusCode::CONFLICT,
            "dm_peer_deactivated",
        )
        .await;
        assert_eq!(f.snapshot().await, before);
        assert_eq!(
            json!(edited(edit(&f.app, &f.token, dm, uuid(&root["id"]), op).await).await),
            json!(first)
        );
    }
}
