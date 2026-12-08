use super::*;
use crate::test_support::{Blocked, Count, wait_blocked};
use std::time::Duration;

#[fukulow_test::test]
async fn verify_snapshot_stays_consistent_across_committing_writers(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let edit = f.post(f.channel, "abcd").await;
    let delete = f.post(f.channel, "old").await;
    let gate = AFTER_SNAPSHOT.register(f.org);
    let scan = tokio::spawn({
        let pool = f.pools.app.clone();
        let org = f.org;
        async move { verify(&pool, org).await.unwrap() }
    });
    gate.entered().await;
    assert_eq!(f.edit(&edit, "abef").await, StatusCode::OK);
    assert_eq!(f.delete(&delete).await, StatusCode::OK);
    f.post(f.channel, "new message").await;
    gate.release();
    assert_eq!(
        scan.await.unwrap(),
        Report {
            messages_scanned: 2,
            ..Default::default()
        }
    );
    assert_eq!(
        verify(&f.pools.app, f.org).await.unwrap(),
        Report {
            messages_scanned: 3,
            ..Default::default()
        }
    );
}

#[fukulow_test::test]
async fn repair_rereads_a_body_edited_between_detection_and_lock(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let m = f.post(f.channel, "abcd").await;
    f.remove(&m, "ab").await;
    let gate = BEFORE_LOCK.register(id(&m));
    let task = tokio::spawn({
        let pool = f.pools.app.clone();
        let org = f.org;
        async move { fixed(&pool, org).await }
    });
    gate.entered().await;
    // The missing term stays in the old/new intersection, so Edit can commit.
    assert_eq!(f.edit(&m, "abef").await, StatusCode::OK);
    gate.release();
    assert_eq!(
        task.await.unwrap(),
        Changes {
            messages: 1,
            inserted: 1,
            removed: 0
        }
    );
    assert!(!f.rows().await.iter().any(|row| row.2 == "bc"));
}

#[fukulow_test::test]
async fn repair_serializes_with_delete_send_reply_and_another_repair(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let parent = f.post(f.channel, "parent").await;
    for write in ["send", "reply", "delete", "repair"] {
        let m = f.post(f.channel, "abcd").await;
        f.extra(&m, "zz").await;
        let gate = AFTER_LOCK.register(id(&m));
        let task = tokio::spawn({
            let pool = f.pools.app.clone();
            let org = f.org;
            async move { fixed(&pool, org).await }
        });
        gate.entered().await;
        let holder: i32 = sqlx::query_scalar(
            "SELECT pid FROM pg_locks WHERE locktype='advisory' AND granted
             AND database=(SELECT oid FROM pg_database WHERE datname=current_database())",
        )
        .fetch_one(&f.pools.admin)
        .await
        .unwrap();
        let writer = tokio::spawn({
            let (pool, org, app, token, channel) = (
                f.pools.app.clone(),
                f.org,
                f.app.clone(),
                f.token.clone(),
                f.channel,
            );
            let parent = id(&parent);
            async move {
                match write {
                    "repair" => assert_eq!(fixed(&pool, org).await, Changes::default()),
                    "delete" => {
                        let response = request(
                            &app,
                            "POST",
                            &format!("/api/v1/channels/{channel}/messages/{}/delete", id(&m)),
                            &token,
                            json!({"operation_id":Uuid::new_v4(),"expected_version":m["version"]}),
                        )
                        .await;
                        assert_eq!(response.status(), StatusCode::OK);
                    }
                    _ => {
                        let mut payload = input(Uuid::new_v4(), "new body");
                        if write == "reply" {
                            payload["reply_to"] = json!(parent);
                        }
                        let response = request(
                            &app,
                            "POST",
                            &format!("/api/v1/channels/{channel}/messages"),
                            &token,
                            payload,
                        )
                        .await;
                        assert_eq!(response.status(), StatusCode::CREATED);
                    }
                }
            }
        });
        wait_blocked(
            &f.pools.admin,
            Blocked::LockQueryBehind("%pg_advisory_xact_lock(%", holder),
            Count::Exactly(1),
            Duration::from_secs(3),
        )
        .await;
        gate.release();
        assert_eq!(task.await.unwrap().removed, 1, "{write}");
        writer.await.unwrap();
    }
    assert!(verify(&f.pools.app, f.org).await.unwrap().consistent());
}

#[fukulow_test::test]
async fn repair_rolls_back_on_failure_and_interruption_then_retries(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let m = f.post(f.channel, "ababa").await;
    f.remove(&m, "ab").await;
    f.extra(&m, "zz").await;
    let before = f.rows().await;
    sqlx::raw_sql(
        "CREATE FUNCTION fail_repair() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected repair insert failure'; END $$;
        CREATE TRIGGER fail_repair BEFORE INSERT ON message_search_terms
        FOR EACH ROW EXECUTE FUNCTION fail_repair();",
    )
    .execute(&f.pools.admin)
    .await
    .unwrap();
    assert_eq!(repair(&f.pools.app, f.org).await, Err(Failure::Database));
    assert_eq!(f.rows().await, before);
    sqlx::raw_sql("DROP TRIGGER fail_repair ON message_search_terms")
        .execute(&f.pools.admin)
        .await
        .unwrap();

    let gate = AFTER_DELETE.register(id(&m));
    let task = tokio::spawn({
        let pool = f.pools.app.clone();
        let org = f.org;
        async move { repair(&pool, org).await }
    });
    gate.entered().await;
    assert_eq!(f.rows().await, before);
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert_eq!(f.rows().await, before);
    assert_eq!(
        fixed(&f.pools.app, f.org).await,
        Changes {
            messages: 1,
            inserted: 1,
            removed: 1
        }
    );
}

#[fukulow_test::test]
async fn repair_timeout_is_incomplete_and_safe_to_retry(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let m = f.post(f.channel, "ababa").await;
    f.extra(&m, "zz").await;
    let before = f.rows().await;
    let mut blocker = f.pools.admin.begin().await.unwrap();
    crate::messages::commit::lock_exclusive(&mut blocker, f.org, f.channel)
        .await
        .unwrap();
    let Err(error) = storage::lock(&f.pools.app, f.org, f.channel).await else {
        panic!("expected lock timeout");
    };
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("55P03")
    );
    assert_eq!(repair(&f.pools.app, f.org).await, Err(Failure::Timeout));
    blocker.rollback().await.unwrap();
    assert_eq!(f.rows().await, before);
    assert_eq!(fixed(&f.pools.app, f.org).await.removed, 1);
}

#[fukulow_test::test]
async fn repair_checks_a_fresh_snapshot_and_never_confirms_ambiguous_commit(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let m = f.post(f.channel, "ababa").await;
    f.extra(&m, "zz").await;
    UNCONFIRMED_COMMIT.register(id(&m));
    assert_eq!(
        repair(&f.pools.app, f.org).await,
        Ok(RepairOutcome::CommitUnconfirmed {
            verification: Ok(Report {
                messages_scanned: 1,
                ..Default::default()
            })
        })
    );

    let gate = BEFORE_FINAL_VERIFY.register(f.org);
    let task = tokio::spawn({
        let pool = f.pools.app.clone();
        let org = f.org;
        async move { repair(&pool, org).await.unwrap() }
    });
    gate.entered().await;
    f.extra(&m, "zz").await;
    gate.release();
    assert_eq!(
        task.await.unwrap(),
        RepairOutcome::Verified {
            changes: Changes::default(),
            report: Report {
                messages_scanned: 1,
                messages_affected: 1,
                extra: 1,
                ..Default::default()
            }
        }
    );
}
