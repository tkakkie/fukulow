use super::*;
use crate::test_support::{Blocked, Count, wait_blocked};
use std::time::Duration;

fn spawn_delete(
    app: &Router,
    token: &str,
    channel: Uuid,
    message: &Value,
    op: Value,
) -> tokio::task::JoinHandle<Response> {
    let (app, token, id) = (app.clone(), token.to_owned(), uuid(&message["id"]));
    tokio::spawn(async move { delete(&app, &token, channel, id, op).await })
}

async fn barrier(pool: &PgPool) {
    wait_blocked(
        pool,
        Blocked::LockQuery("%pg_advisory_xact_lock(hashtextextended%135)%"),
        Count::AtLeast(1),
        Duration::from_secs(4),
    )
    .await;
}

#[fukulow_test::test]
async fn delete_prepares_terms_before_taking_a_global_writer_permit(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let target = f.root().await;
    let work = &f.state.message_delivery;
    work.flush().await;
    let admission = work.admission();
    let all_permits = admission.available_permits();
    let op = intent(&target);
    let extraction =
        crate::messages::send::preparation::pause_preparation(uuid(&op["operation_id"]));
    let deletion = spawn_delete(&f.app, &f.token, f.channel, &target, op);
    extraction.entered().await;
    let available_while_extracting = admission.available_permits();
    extraction.release();
    deleted(deletion.await.unwrap()).await;
    assert_eq!(available_while_extracting, all_permits);
}

#[fukulow_test::test]
async fn delete_in_flight_same_operation_returns_committed_outcome_after_receipt_miss(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    let target = f.root().await;
    let op = intent(&target);
    let key = uuid(&op["operation_id"]);
    let commit = pause_commit(key);
    let sender = (f.org, f.actor);
    let limit = f.state.message_delivery.send_limiter.enforce();
    let initial = limit.remaining(sender);
    let first = spawn_delete(&f.app, &f.token, f.channel, &target, op.clone());
    commit.entered().await;
    assert_eq!(limit.remaining(sender), initial - 1);
    let before_commit = history::pause_delete_preflight(key);
    // A second process has independent admission, but shares the database gates.
    let mut second_state = AppState::for_test(f.pool.clone()).await;
    second_state.message_delivery.send_limiter = limit.clone();
    let second_app = enabled(second_state);
    let second = spawn_delete(&second_app, &f.token, f.channel, &target, op.clone());
    before_commit.entered().await;
    before_commit.release();
    barrier(&f.pool).await;
    assert_eq!(limit.remaining(sender), initial - 2);
    while limit.charge(sender).is_ok() {}
    error(
        f.delete(&target, &op).await,
        StatusCode::TOO_MANY_REQUESTS,
        "send_rate_limited",
    )
    .await;
    commit.release();
    let first = deleted(first.await.unwrap()).await;
    let second = deleted(second.await.unwrap()).await;
    assert_eq!(json!(first), json!(second));
    let state = f.snapshot().await;
    assert_eq!(state["counter"][0]["seq"], 2);
    assert_eq!(state["counter"][0]["mutation_seq"], 2);
    assert_eq!(state["log"].as_array().unwrap().len(), 1);
    assert_eq!(state["receipts"].as_array().unwrap().len(), 1);
}

#[fukulow_test::test]
async fn delete_in_flight_different_operation_refuses_deleted_and_allocates_once(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let target = f.root().await;
    let op = intent(&target);
    let commit = pause_commit(uuid(&op["operation_id"]));
    let first = spawn_delete(&f.app, &f.token, f.channel, &target, op);
    commit.entered().await;
    let second_app = enabled(AppState::for_test(f.pool.clone()).await);
    let second = spawn_delete(&second_app, &f.token, f.channel, &target, intent(&target));
    barrier(&f.pool).await;
    commit.release();
    assert_eq!(deleted(first.await.unwrap()).await.outcome_version, 2);
    error(
        second.await.unwrap(),
        StatusCode::CONFLICT,
        "message_deleted",
    )
    .await;
    assert_eq!(f.snapshot().await["log"].as_array().unwrap().len(), 1);
}

#[fukulow_test::test]
async fn delete_and_move_serialize_versions_and_keep_tombstone_after_move(pool: PgPool) {
    let f = Fixture::new(pool).await;
    for delete_first in [false, true] {
        let root = f.root().await;
        let id = uuid(&root["id"]);
        let op = intent(&root);
        let move_op = json!({"operation_id":Uuid::new_v4(),"expected_version":root["version"],"topic_name":"Move"});
        let hold = pause_commit(uuid(if delete_first {
            &op["operation_id"]
        } else {
            &move_op["operation_id"]
        }));
        let move_path = format!("/api/v1/channels/{}/messages/{id}/move", f.channel);
        let move_app = if delete_first {
            router(&f.pool).await
        } else {
            f.app.clone()
        };
        let delete_app = if delete_first {
            f.app.clone()
        } else {
            enabled(AppState::for_test(f.pool.clone()).await)
        };
        let move_task = || {
            let (app, token, path, op) = (
                move_app.clone(),
                f.token.clone(),
                move_path.clone(),
                move_op.clone(),
            );
            tokio::spawn(async move { request(&app, "POST", &path, &token, op).await })
        };
        let (moving, deleting) = if delete_first {
            let deleting = spawn_delete(&delete_app, &f.token, f.channel, &root, op.clone());
            hold.entered().await;
            (move_task(), deleting)
        } else {
            let moving = move_task();
            hold.entered().await;
            (
                moving,
                spawn_delete(&delete_app, &f.token, f.channel, &root, op.clone()),
            )
        };
        barrier(&f.pool).await;
        hold.release();
        if delete_first {
            let original = deleted(deleting.await.unwrap()).await;
            error(
                moving.await.unwrap(),
                StatusCode::CONFLICT,
                "version_conflict",
            )
            .await;
            let mut moved = move_op.clone();
            moved["expected_version"] = json!(original.outcome_version);
            assert_eq!(
                request(&f.app, "POST", &move_path, &f.token, moved)
                    .await
                    .status(),
                StatusCode::OK
            );
            let canonical = deleted(f.delete(&root, &op).await).await;
            assert_eq!(canonical.outcome_version, original.outcome_version);
            assert_eq!(canonical.message.version, original.outcome_version + 1);
            assert!(canonical.message.topic_id.is_some());
        } else {
            let moved = moving.await.unwrap();
            assert_eq!(moved.status(), StatusCode::OK);
            let moved = body(moved).await;
            error(
                deleting.await.unwrap(),
                StatusCode::CONFLICT,
                "version_conflict",
            )
            .await;
            let mut op = op;
            op["expected_version"] = moved["chain_version"].clone();
            let result = deleted(f.delete(&root, &op).await).await;
            assert_eq!(json!(result.message.topic_id), moved["topic_id"]);
        }
    }
}

#[fukulow_test::test]
async fn reply_to_deleted_parent_pays_before_and_after_barrier_while_prior_reply_retries(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    for delete_first in [false, true] {
        let root = f.root().await;
        let key = Uuid::new_v4();
        let reply = json!({"client_message_id":key,"body":"Reply survives","reply_to":root["id"]});
        let op = intent(&root);
        let hold = pause_commit(if delete_first {
            uuid(&op["operation_id"])
        } else {
            key
        });
        let send_state = if delete_first {
            AppState::for_test(f.pool.clone()).await
        } else {
            f.state.clone()
        };
        let send_app = enabled(send_state.clone());
        let send_limit = send_state.message_delivery.send_limiter.enforce();
        let sender = (f.org, f.actor);
        let initial = send_limit.remaining(sender);
        let delete_app = if delete_first {
            f.app.clone()
        } else {
            enabled(AppState::for_test(f.pool.clone()).await)
        };
        let send_task = || {
            let (app, token, channel, reply) =
                (send_app.clone(), f.token.clone(), f.channel, reply.clone());
            tokio::spawn(async move { send(&app, &token, channel, reply).await })
        };
        let (sending, deleting) = if delete_first {
            let deleting = spawn_delete(&delete_app, &f.token, f.channel, &root, op);
            hold.entered().await;
            (send_task(), deleting)
        } else {
            let sending = send_task();
            hold.entered().await;
            (
                sending,
                spawn_delete(&delete_app, &f.token, f.channel, &root, op),
            )
        };
        barrier(&f.pool).await;
        hold.release();
        let result = deleted(deleting.await.unwrap()).await;
        let sending = sending.await.unwrap();
        if delete_first {
            error(sending, StatusCode::CONFLICT, "message_deleted").await;
            assert_eq!(send_limit.remaining(sender), initial - 1);
            assert_eq!(
                result.outcome_version,
                root["version"].as_i64().unwrap() + 1
            );
        } else {
            assert_eq!(sending.status(), StatusCode::CREATED);
            assert_eq!(
                body(sending).await,
                sent(&f.app, &f.token, f.channel, reply.clone()).await
            );
            assert_eq!(
                result.outcome_version,
                root["version"].as_i64().unwrap() + 2
            );
        }
        let before = f.snapshot().await;
        let limit = f.state.message_delivery.send_limiter.enforce();
        let sender = (f.org, f.actor);
        // Reset the test clock to a full bucket. The fresh refusal must use one token.
        limit.advance(Duration::from_secs(30));
        let late =
            json!({"client_message_id":Uuid::new_v4(),"body":"No new Reply","reply_to":root["id"]});
        error(
            send(&f.app, &f.token, f.channel, late.clone()).await,
            StatusCode::CONFLICT,
            "message_deleted",
        )
        .await;
        for _ in 1..super::super::super::limiter::BURST {
            limit.charge(sender).unwrap();
        }
        let mut next = late;
        next["client_message_id"] = json!(Uuid::new_v4());
        error(
            send(&f.app, &f.token, f.channel, next).await,
            StatusCode::TOO_MANY_REQUESTS,
            "send_rate_limited",
        )
        .await;
        assert_eq!(f.snapshot().await, before);
        limit.advance(Duration::from_secs(30));
    }
}

#[fukulow_test::test]
async fn reply_to_deleted_parent_refuses_while_channel_barrier_is_held(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let root = f.root().await;
    deleted(f.delete(&root, &intent(&root)).await).await;
    let before = f.snapshot().await;
    let mut held = f.pool.begin().await.unwrap();
    crate::messages::commit::lock(&mut held, f.org, f.channel, false)
        .await
        .unwrap();
    let rejected = tokio::time::timeout(
        Duration::from_secs(4),
        send(
            &f.app,
            &f.token,
            f.channel,
            json!({
                "client_message_id":Uuid::new_v4(),"body":"no Reply","reply_to":root["id"]
            }),
        ),
    )
    .await
    .expect("deleted parent must be refused while the barrier is held");
    error(rejected, StatusCode::CONFLICT, "message_deleted").await;
    held.rollback().await.unwrap();
    assert_eq!(f.snapshot().await, before);
}

#[fukulow_test::test]
async fn reply_receipt_missed_at_first_lookup_is_resolved_when_parent_is_deleted(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let other_process = enabled(AppState::for_test(f.pool.clone()).await);
    for after_barrier in [false, true] {
        for same_intent in [false, true] {
            let root = f.root().await;
            let key = Uuid::new_v4();
            let canonical =
                json!({"client_message_id":key,"body":"original Reply","reply_to":root["id"]});
            let mut pending = canonical.clone();
            if !same_intent {
                pending["body"] = json!("changed Reply");
            }
            let gate = if after_barrier {
                history::pause_reply_parent(key)
            } else {
                crate::messages::tests::removal::pause_before_parent(key)
            };
            let waiter = {
                let (app, token, channel) = (other_process.clone(), f.token.clone(), f.channel);
                tokio::spawn(async move { send(&app, &token, channel, pending).await })
            };
            gate.entered().await;
            let committed = sent(&f.app, &f.token, f.channel, canonical).await;
            deleted(f.delete(&root, &intent(&root)).await).await;
            let before = f.snapshot().await;
            gate.release();
            let outcome = waiter.await.unwrap();
            if same_intent {
                assert_eq!(outcome.status(), StatusCode::CREATED);
                assert_eq!(body(outcome).await, committed);
            } else {
                error(
                    outcome,
                    StatusCode::CONFLICT,
                    "client message id reused with different body, channel, Topic or reply target",
                )
                .await;
            }
            assert_eq!(f.snapshot().await, before);
        }
    }
}

#[fukulow_test::test]
async fn delete_and_reaction_share_barrier_and_hide_reactions_of_tombstones(pool: PgPool) {
    let f = Fixture::new(pool).await;
    for delete_first in [false, true] {
        let root = f.root().await;
        let op = intent(&root);
        let reaction =
            json!({"operation_id":Uuid::new_v4(),"member_id":f.actor,"emoji":"👍","present":true});
        let hold = pause_commit(uuid(if delete_first {
            &op["operation_id"]
        } else {
            &reaction["operation_id"]
        }));
        let other_app = enabled(AppState::for_test(f.pool.clone()).await);
        let (reaction_app, delete_app) = if delete_first {
            (other_app, f.app.clone())
        } else {
            (f.app.clone(), other_app)
        };
        let react_task = || {
            let (app, token, target, channel, reaction) = (
                reaction_app.clone(),
                f.token.clone(),
                uuid(&root["id"]),
                f.channel,
                reaction.clone(),
            );
            tokio::spawn(async move {
                request(
                    &app,
                    "POST",
                    &format!("/api/v1/channels/{channel}/messages/{target}/reactions"),
                    &token,
                    reaction,
                )
                .await
            })
        };
        let (reacting, deleting) = if delete_first {
            let deleting = spawn_delete(&delete_app, &f.token, f.channel, &root, op);
            hold.entered().await;
            (react_task(), deleting)
        } else {
            let reacting = react_task();
            hold.entered().await;
            (
                reacting,
                spawn_delete(&delete_app, &f.token, f.channel, &root, op),
            )
        };
        barrier(&f.pool).await;
        hold.release();
        let result = deleted(deleting.await.unwrap()).await;
        if delete_first {
            error(
                reacting.await.unwrap(),
                StatusCode::CONFLICT,
                "message_deleted",
            )
            .await;
            assert_eq!(result.outcome_version, result.message.created_seq + 1);
        } else {
            assert_eq!(reacting.await.unwrap().status(), StatusCode::OK);
            assert_eq!(result.outcome_version, result.message.created_seq + 2);
        }
    }
}

#[fukulow_test::test]
async fn delete_holds_private_grant_through_commit_and_refuses_after_parallel_revoke(pool: PgPool) {
    let f = Fixture::new(pool).await;
    for delete_first in [false, true] {
        let private = Uuid::new_v4();
        channel(&f.pool, f.org, private, f.actor, true).await;
        let (sender, token) = f.member().await;
        sqlx::query(
            "INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)",
        )
        .bind(f.org)
        .bind(private)
        .bind(sender)
        .execute(&f.pool)
        .await
        .unwrap();
        let root = sent(
            &f.app,
            &token,
            private,
            input(Uuid::new_v4(), "own Message"),
        )
        .await;
        let op = intent(&root);
        let key = uuid(&op["operation_id"]);
        let hold = if delete_first {
            pause_commit(key)
        } else {
            history::pause_delete_preflight(key)
        };
        let deleting = spawn_delete(&f.app, &token, private, &root, op.clone());
        hold.entered().await;
        let pool = f.pool.clone();
        let org = f.org;
        let revoking = tokio::spawn(async move {
            sqlx::query("DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3")
                .bind(org).bind(private).bind(sender).execute(&pool).await.unwrap();
        });
        if delete_first {
            wait_blocked(
                &f.pool,
                Blocked::LockQuery("DELETE FROM channel_members%"),
                Count::AtLeast(1),
                Duration::from_secs(4),
            )
            .await;
            hold.release();
            deleted(deleting.await.unwrap()).await;
            revoking.await.unwrap();
        } else {
            revoking.await.unwrap();
            hold.release();
            error(
                deleting.await.unwrap(),
                StatusCode::NOT_FOUND,
                "channel not found",
            )
            .await;
            deleted(
                delete(
                    &f.app,
                    &f.token,
                    private,
                    uuid(
                        &{
                            // Use a visible sender control in the same Channel.
                            sent(
                                &f.app,
                                &f.token,
                                private,
                                input(Uuid::new_v4(), "creator Message"),
                            )
                            .await
                        }["id"],
                    ),
                    json!({"operation_id":Uuid::new_v4(),"expected_version":2}),
                )
                .await,
            )
            .await;
        }
        error(
            delete(&f.app, &token, private, uuid(&root["id"]), op).await,
            StatusCode::NOT_FOUND,
            "channel not found",
        )
        .await;
    }
}
