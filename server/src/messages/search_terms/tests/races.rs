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
            messages_scanned: 3,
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
            batches: 1,
            inserted: 1,
            removed: 0
        }
    );
    assert!(!f.rows().await.iter().any(|row| row.2 == "bc"));
}

#[fukulow_test::test]
async fn repair_serializes_with_edit_delete_send_reply_move_reaction_and_another_repair(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    let parent = f.post(f.channel, "parent").await;
    for write in [
        "send", "reply", "edit", "delete", "repair", "move", "reaction",
    ] {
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
            let actor = f.actor;
            async move {
                match write {
                    "repair" => assert_eq!(fixed(&pool, org).await, Changes::default()),
                    "edit" | "delete" | "move" | "reaction" => {
                        let mut payload =
                            json!({"operation_id":Uuid::new_v4(),"expected_version":m["version"]});
                        match write {
                            "edit" => payload["body"] = json!("xyxx"),
                            "move" => payload["topic_name"] = json!("moved"),
                            "reaction" => {
                                payload = json!({
                                    "operation_id": Uuid::new_v4(),
                                    "member_id": actor,
                                    "emoji": "👍",
                                    "present": true,
                                })
                            }
                            _ => {}
                        }
                        let endpoint = if write == "reaction" {
                            "reactions"
                        } else {
                            write
                        };
                        let response = request(
                            &app,
                            "POST",
                            &format!("/api/v1/channels/{channel}/messages/{}/{endpoint}", id(&m)),
                            &token,
                            payload,
                        )
                        .await;
                        let status = response.status();
                        assert_eq!(status, StatusCode::OK, "{write}: {}", body(response).await);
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
async fn repair_checks_a_fresh_snapshot_and_never_confirms_ambiguous_commit(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let m = f.post(f.channel, "ababa").await;
    f.extra(&m, "zz").await;
    UNCONFIRMED_COMMIT.register(id(&m));
    assert_eq!(
        repair(&f.pools.app, f.org).await,
        Ok(RepairOutcome::Verified {
            changes: Changes::default(),
            failures: Failures {
                total: 1,
                samples: vec![(id(&m), Failure::CommitUnconfirmed)],
            },
            report: Report {
                messages_scanned: 1,
                ..Default::default()
            },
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
            failures: Failures::default(),
            report: Report {
                messages_scanned: 1,
                extra: 1,
                ..Default::default()
            }
        }
    );
}

#[fukulow_test::test]
async fn repair_rereads_an_edit_between_insert_batches(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let mut text: String = (0x20000..0x20000 + 2_400)
        .filter_map(char::from_u32)
        .collect();
    let m = f.post(f.channel, &text).await;
    let last = text.pop().unwrap().to_string();
    text.push('Ω');
    // Leave the terms Edit will remove, but damage the unchanged prefix,
    // including keys whose place is in the second repair batch.
    sqlx::query("DELETE FROM message_search_terms WHERE organization_id=$1 AND message_id=$2 AND strpos(term, $3)=0")
        .bind(f.org).bind(id(&m)).bind(&last).execute(&f.pools.admin).await.unwrap();
    let gate = AFTER_INSERT_BATCH.register(id(&m));
    let task = tokio::spawn({
        let pool = f.pools.app.clone();
        let org = f.org;
        async move { fixed(&pool, org).await }
    });
    gate.entered().await;
    let edited = f.edit(&m, &text).await;
    gate.release();
    assert_eq!(edited, StatusCode::OK);
    let changes = task.await.unwrap();
    assert_eq!(changes.batches, 2);
    assert!(!f.rows().await.iter().any(|row| row.2.contains(&last)));
}

#[fukulow_test::test]
async fn repair_rechecks_a_shared_term_when_edits_restore_the_body(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let original: String = "ab"
        .chars()
        .chain((0x20000..0x20000 + 2_400).filter_map(char::from_u32))
        .collect();
    let mut edited = original.clone();
    edited.pop().unwrap();
    edited.push('Ω');
    let message = f.post(f.channel, &original).await;
    f.remove(&message, "ab").await;

    let gate = AFTER_INSERT_BATCH.register(id(&message));
    let task = tokio::spawn({
        let pool = f.pools.app.clone();
        let org = f.org;
        async move { fixed(&pool, org).await }
    });
    gate.entered().await;
    // Damage a key the first batch already repaired. Both Edits leave it missing.
    f.remove(&message, "ab").await;
    let response = f.edit_response(&message, &edited).await;
    assert_eq!(response.status(), StatusCode::OK);
    let edited_message = &body(response).await["message"];
    assert_eq!(f.edit(edited_message, &original).await, StatusCode::OK);
    assert!(!f.rows().await.iter().any(|row| row.2 == "ab"));
    gate.release();

    assert_eq!(task.await.unwrap().inserted, 2);
    assert!(f.rows().await.iter().any(|row| row.2 == "ab"));
}

#[fukulow_test::test]
async fn verify_keeps_damage_behind_lookup_and_message_positions(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let edit = f.post(f.channel, "abcd").await;
    let delete = f.post(f.channel, "xy").await;
    let filler = f.post(f.channel, "mm").await;
    f.extra(&delete, "aa").await;
    sqlx::query("UPDATE message_search_terms SET created_at='infinity' WHERE organization_id=$1 AND message_id=$2 AND term='ab'")
        .bind(f.org).bind(id(&edit)).execute(&f.pools.admin).await.unwrap();
    sqlx::query(
        "INSERT INTO message_search_terms
        SELECT organization_id,channel_id,'mm',created_at - n * interval '1s',id
        FROM messages CROSS JOIN generate_series(1,512) n WHERE organization_id=$1 AND id=$2",
    )
    .bind(f.org)
    .bind(id(&filler))
    .execute(&f.pools.admin)
    .await
    .unwrap();
    let extras = AFTER_EXTRAS_PAGE.register(f.org);
    let missing = AFTER_MISSING_MESSAGE.register(id(&edit));
    let scan = tokio::spawn({
        let pool = f.pools.app.clone();
        let org = f.org;
        async move { verify(&pool, org).await.unwrap() }
    });
    extras.entered().await;
    // These writers commit behind the term position. Delete leaves the
    // already counted 'aa' row, and Edit inserts valid keys before 'mm'.
    assert_eq!(f.delete(&delete).await, StatusCode::OK);
    extras.release();
    missing.entered().await;
    // The Message position has now passed the missing 'ab'. Edit leaves it
    // missing and leaves the wrong-date copy as well.
    assert_eq!(f.edit(&edit, "abef").await, StatusCode::OK);
    missing.release();
    let report = scan.await.unwrap();
    assert_eq!(
        (
            report.extra,
            report.wrong_created_at,
            report.missing,
            report.left_after_delete
        ),
        (514, 513, 1, 0)
    );
    let after = verify(&f.pools.app, f.org).await.unwrap();
    assert_eq!(
        (after.extra, after.missing, after.left_after_delete),
        (513, 1, 1)
    );
}
