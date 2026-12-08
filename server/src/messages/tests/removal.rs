use super::*;
use crate::test_support::Gates;
use crate::test_support::{Blocked, Count, wait_blocked};
use std::time::Duration;
static GATES: Gates<Uuid> = Gates::new();
pub(crate) async fn pause(key: Uuid) {
    GATES.pause(key).await;
}

pub(super) fn pause_before_parent(key: Uuid) -> std::sync::Arc<crate::test_support::Gate> {
    GATES.register(key)
}

#[fukulow_test::test]
async fn send_grant_and_role_locks_order_removal_after_commit_and_deny_removal_first(pool: PgPool) {
    for case in ["private", "guest", "role"] {
        let (_, org, sender, channel, token) = fixture(&pool).await;
        if case == "private" {
            sqlx::query(
                "UPDATE channels SET visibility='private' WHERE organization_id=$1 AND id=$2",
            )
            .bind(org)
            .bind(channel)
            .execute(&pool)
            .await
            .unwrap();
        }
        if case != "role" {
            sqlx::query("INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)").bind(org).bind(channel).bind(sender).execute(&pool).await.unwrap();
        }
        if case == "guest" {
            sqlx::query("UPDATE users SET role='guest' WHERE organization_id=$1 AND id=$2")
                .bind(org)
                .bind(sender)
                .execute(&pool)
                .await
                .unwrap();
        }
        if case == "private" {
            let keeper = Uuid::new_v4();
            member(&pool, org, keeper).await;
            sqlx::query("INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)")
                .bind(org).bind(channel).bind(keeper).execute(&pool).await.unwrap();
        }
        let state = AppState::for_test(pool.clone()).await;
        let app = crate::app(state.clone(), Default::default());
        let key = Uuid::new_v4();
        let gate = GATES.register(key);
        let send = {
            let app = app.clone();
            let token = token.clone();
            tokio::spawn(async move {
                request(
                    &app,
                    "POST",
                    &format!("/api/v1/channels/{channel}/messages"),
                    &token,
                    json!({"client_message_id":key,"body":"send first"}),
                )
                .await
            })
        };
        gate.entered().await;
        let revoke = {
            let pool = pool.clone();
            let app = app.clone();
            let token = token.clone();
            tokio::spawn(async move {
                if case == "role" {
                    sqlx::query("UPDATE users SET role='guest' WHERE organization_id=$1 AND id=$2")
                        .bind(org)
                        .bind(sender)
                        .execute(&pool)
                        .await
                        .unwrap();
                } else {
                    assert_eq!(
                        request(
                            &app,
                            "DELETE",
                            &format!("/api/v1/channels/{channel}/members/{sender}"),
                            &token,
                            Value::Null
                        )
                        .await
                        .status(),
                        StatusCode::NO_CONTENT
                    );
                }
            })
        };
        // #311 excludes new Member SHARE locks before touching grants. Removal
        // may now wait on its target Member before it reaches the DELETE.
        wait_blocked(
            &pool,
            Blocked::LockQueries(&[
                "DELETE FROM channel_members%",
                "UPDATE users SET role=%",
                "SELECT name,role,membership_revision%FOR NO KEY UPDATE",
                "SELECT visibility=%",
                "SELECT COALESCE(visibility=%",
            ]),
            Count::AtLeast(1),
            Duration::from_secs(2),
        )
        .await;
        assert!(!revoke.is_finished());
        gate.release();
        assert_eq!(send.await.unwrap().status(), StatusCode::CREATED);
        revoke.await.unwrap();
        let r = request(
            &app,
            "POST",
            &format!("/api/v1/channels/{channel}/messages"),
            &token,
            json!({"client_message_id":key,"body":"send first"}),
        )
        .await;
        assert_eq!(r.status(), StatusCode::NOT_FOUND);
        let before: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM messages WHERE organization_id=$1 AND channel_id=$2",
        )
        .bind(org)
        .bind(channel)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(before, 1);
        for input in [
            json!({"client_message_id":Uuid::new_v4(),"body":"ordinary"}),
            json!({"client_message_id":Uuid::new_v4(),"body":"Topic","topic_name":"Denied"}),
        ] {
            assert_eq!(
                request(
                    &app,
                    "POST",
                    &format!("/api/v1/channels/{channel}/messages"),
                    &token,
                    input
                )
                .await
                .status(),
                StatusCode::NOT_FOUND
            );
        }
        let counts:(i64,i64,i64)=sqlx::query_as("SELECT (SELECT count(*) FROM messages WHERE organization_id=$1 AND channel_id=$2),(SELECT count(*) FROM topics WHERE organization_id=$1 AND channel_id=$2),(SELECT seq FROM channel_message_sequences WHERE organization_id=$1 AND channel_id=$2)").bind(org).bind(channel).fetch_one(&pool).await.unwrap();
        assert_eq!(counts, (1, 0, 1));
    }
}

#[fukulow_test::test]
async fn unread_mark_and_removal_serialize_without_recreating_revoked_positions(pool: PgPool) {
    for guest in [false, true] {
        let (_, org, sender, channel, token) = fixture(&pool).await;
        sqlx::query(
            "INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)",
        )
        .bind(org)
        .bind(channel)
        .bind(sender)
        .execute(&pool)
        .await
        .unwrap();
        if guest {
            sqlx::query("UPDATE users SET role='guest' WHERE organization_id=$1 AND id=$2")
                .bind(org)
                .bind(sender)
                .execute(&pool)
                .await
                .unwrap();
        } else {
            sqlx::query(
                "UPDATE channels SET visibility='private' WHERE organization_id=$1 AND id=$2",
            )
            .bind(org)
            .bind(channel)
            .execute(&pool)
            .await
            .unwrap();
        }
        let app = router(&pool).await;
        let topic_response = send(
            &app,
            &token,
            channel,
            json!({"client_message_id":Uuid::new_v4(),"body":"ordinary"}),
        )
        .await;
        assert_eq!(topic_response.status(), StatusCode::CREATED);
        let topic = body(topic_response).await;
        let key = Uuid::new_v4();
        let tr = request(
            &app,
            "POST",
            &format!("/api/v1/channels/{channel}/messages"),
            &token,
            json!({"client_message_id":key,"body":"Topic body","topic_name":"Topic"}),
        )
        .await;
        assert_eq!(tr.status(), StatusCode::CREATED);
        let tr = body(tr).await;
        let topic_id = tr["topic_id"].as_str().unwrap();
        let gate = GATES.register(sender);
        let mark = {
            let app = app.clone();
            let token = token.clone();
            tokio::spawn(async move {
                request(
                    &app,
                    "PUT",
                    &format!("/api/v1/channels/{channel}/read"),
                    &token,
                    json!({"read_seq":99}),
                )
                .await
            })
        };
        gate.entered().await;
        let remove = {
            let pool = pool.clone();
            tokio::spawn(async move {
                sqlx::query("DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3").bind(org).bind(channel).bind(sender).execute(&pool).await.unwrap();
            })
        };
        wait_blocked(
            &pool,
            Blocked::LockQuery("DELETE FROM channel_members%"),
            Count::AtLeast(1),
            Duration::from_secs(2),
        )
        .await;
        gate.release();
        assert_eq!(mark.await.unwrap().status(), StatusCode::OK);
        remove.await.unwrap();
        for suffix in ["read".into(), format!("topics/{topic_id}/read")] {
            assert_eq!(
                request(
                    &app,
                    "PUT",
                    &format!("/api/v1/channels/{channel}/{suffix}"),
                    &token,
                    json!({"read_seq":99})
                )
                .await
                .status(),
                StatusCode::NOT_FOUND
            );
        }
        let positions:i64=sqlx::query_scalar("SELECT (SELECT count(*) FROM channel_read_positions WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3)+(SELECT count(*) FROM topic_read_positions WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3)").bind(org).bind(channel).bind(sender).fetch_one(&pool).await.unwrap();
        assert_eq!(positions, 0);
        assert_eq!(topic["created_seq"], 1);
        sqlx::query(
            "INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)",
        )
        .bind(org)
        .bind(channel)
        .bind(sender)
        .execute(&pool)
        .await
        .unwrap();
        let positions:Vec<i64>=sqlx::query_scalar("SELECT initial_seq FROM channel_read_positions WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3 UNION ALL SELECT read_seq FROM topic_read_positions WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3").bind(org).bind(channel).bind(sender).fetch_all(&pool).await.unwrap();
        assert_eq!(positions, vec![2, 2]);
    }
}

#[fukulow_test::test]
async fn deactivation_send_first_commits_authorship_and_deactivation_first_denies_retries(
    pool: PgPool,
) {
    let (app, org, sender, channel, token) = fixture(&pool).await;
    let owner = Uuid::new_v4();
    let ot = member(&pool, org, owner).await;
    sqlx::query("UPDATE users SET role='owner' WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(owner)
        .execute(&pool)
        .await
        .unwrap();
    let key = Uuid::new_v4();
    let gate = GATES.register(key);
    let sending = {
        let app = app.clone();
        let token = token.clone();
        tokio::spawn(async move {
            send(
                &app,
                &token,
                channel,
                json!({"client_message_id":key,"body":"Historical author"}),
            )
            .await
        })
    };
    gate.entered().await;
    let deactivating = {
        let app = app.clone();
        let ot = ot.clone();
        tokio::spawn(async move {
            request(
                &app,
                "POST",
                &format!("/api/v1/orgs/{org}/members/{sender}/deactivate"),
                &ot,
                Value::Null,
            )
            .await
        })
    };
    wait_blocked(
        &pool,
        Blocked::LockQuery("SELECT name,role,membership_revision%FOR NO KEY UPDATE"),
        Count::AtLeast(1),
        Duration::from_secs(5),
    )
    .await;
    assert!(!deactivating.is_finished());
    gate.release();
    let sent = sending.await.unwrap();
    assert_eq!(sent.status(), StatusCode::CREATED);
    let canonical = body(sent).await;
    assert_eq!(deactivating.await.unwrap().status(), StatusCode::NO_CONTENT);
    for key in [key, Uuid::new_v4()] {
        let response = send(
            &app,
            &token,
            channel,
            json!({"client_message_id":key,"body":"Historical author"}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            body(response).await,
            json!({"error":"organization_unavailable"})
        );
    }
    let history = list(&app, &ot, channel, "").await;
    assert_eq!(history["messages"][0], canonical);
    assert_eq!(canonical["sender"], sender.to_string());
    let n: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM messages WHERE organization_id=$1 AND channel_id=$2",
    )
    .bind(org)
    .bind(channel)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(n, 1);
}

#[fukulow_test::test]
async fn send_waiting_on_member_lock_is_rejected_after_deactivation(pool: PgPool) {
    let (app, org, sender, channel, token) = fixture(&pool).await;
    let mut deactivation = pool.begin().await.unwrap();
    let blocker: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *deactivation)
        .await
        .unwrap();
    // The raw UPDATE stands in for active_target's FOR NO KEY UPDATE on the target Member.
    let deactivated =
        sqlx::query("UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2")
            .bind(org)
            .bind(sender)
            .execute(&mut *deactivation)
            .await
            .unwrap();
    assert_eq!(deactivated.rows_affected(), 1);

    let sending = tokio::spawn(async move {
        send(&app, &token, channel, input(Uuid::new_v4(), "Blocked send")).await
    });
    // The send reaches this lock only after authenticating and checking Channel access.
    wait_blocked(
        &pool,
        Blocked::LockBehind(blocker),
        Count::AtLeast(1),
        Duration::from_secs(5),
    )
    .await;

    deactivation.commit().await.unwrap();

    let response = sending.await.unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        body(response).await,
        json!({"error":"organization_unavailable"})
    );
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM messages WHERE organization_id=$1")
        .bind(org)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 0);
}
