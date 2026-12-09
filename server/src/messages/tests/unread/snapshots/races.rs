use super::*;
use crate::test_support::{Blocked, Count, wait_blocked};
use std::time::Duration;

pub(super) async fn wait_for(pool: &PgPool, sql: &str) {
    wait_blocked(
        pool,
        Blocked::LockQuery(sql),
        Count::AtLeast(1),
        Duration::from_secs(4),
    )
    .await;
}

#[fukulow_test::test]
async fn revoke_regrant_fences_lifetimes(pool: PgPool) {
    for commit_loss in [false, true] {
        let f = Shared::private(&pool, 101).await;
        let topic = f.post(Some("Topic")).await;
        switch(&pool, f.org, true).await;
        f.set_visibility(true).await;
        let peer = f.cohort[0];
        roles::grant(&pool, f.org, f.channel, peer).await;
        let old = f.pointer(&pool, f.viewer).await.unwrap();
        let unaffected = f.pointer(&pool, peer).await.unwrap();
        assert_eq!(old, unaffected);

        let mut loss = scoped(&f.runtime, f.org).await;
        visibility(&mut loss, f.org, f.channel, false).await;
        let gain = tokio::spawn({
            let (runtime, org, channel) = (f.runtime.clone(), f.org, f.channel);
            async move {
                let mut gain = scoped(&runtime, org).await;
                visibility(&mut gain, org, channel, true).await;
                gain
            }
        });
        wait_for(&pool, "UPDATE channels SET visibility%").await;
        if commit_loss {
            loss.commit().await.unwrap();
        } else {
            loss.rollback().await.unwrap();
        }
        let gain = gain.await.unwrap();
        assert_eq!(f.list().await.is_null(), commit_loss);
        gain.commit().await.unwrap();

        let new = f.pointer(&pool, f.viewer).await.unwrap();
        assert_eq!(old.0, new.0);
        assert_eq!(old.1 != new.1, commit_loss);
        assert_eq!(f.pointer(&pool, peer).await.unwrap(), unaffected);
        assert_eq!(f.list().await["unread_count"], 0);
        f.post(Some("Topic")).await;
        assert_eq!(f.list().await["unread_count"], 1);
        assert_eq!(f.mark(Some(&topic), i64::MAX).await["read_seq"], 2);
        f.counts_check(&pool).await;
    }
}

#[fukulow_test::test]
async fn duplicate_grant_preserves_positions(pool: PgPool) {
    let f = Shared::private(&pool, 100).await;
    let topic = f.post(Some("Topic")).await;
    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;
    f.post(Some("Topic")).await;
    f.mark(Some(&topic), 2).await;
    f.mark(None, 2).await;
    let baseline = physical(&pool, f.org).await;
    let mut duplicate = scoped(&f.runtime, f.org).await;
    for _ in 0..2 {
        sqlx::query(
            "INSERT INTO channel_members(organization_id,channel_id,member_id)
                     VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
        )
        .bind(f.org)
        .bind(f.channel)
        .bind(f.viewer)
        .execute(&mut *duplicate)
        .await
        .unwrap();
    }
    let removing = tokio::spawn({
        let (runtime, org, channel, member) = (f.runtime.clone(), f.org, f.channel, f.viewer);
        async move {
            let mut removing = scoped(&runtime, org).await;
            // Lock the Channel in the normal mutation order before calling the grant trigger.
            sqlx::query(
                "SELECT id FROM channels WHERE (organization_id,id)=($1,$2) FOR NO KEY UPDATE",
            )
            .bind(org)
            .bind(channel)
            .execute(&mut *removing)
            .await
            .unwrap();
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text,142))")
                .bind(org)
                .execute(&mut *removing)
                .await
                .unwrap();
            sqlx::query("DELETE FROM channel_members WHERE (organization_id,channel_id,member_id)=($1,$2,$3)")
                .bind(org).bind(channel).bind(member).execute(&mut *removing).await.unwrap();
            removing.commit().await.unwrap();
        }
    });
    wait_for(&pool, "SELECT pg_advisory_xact_lock%").await;
    assert_eq!(physical(&mut *duplicate, f.org).await, baseline);
    duplicate.commit().await.unwrap();
    removing.await.unwrap();
    assert_eq!(physical(&pool, f.org).await, baseline);
    // The redundant grant was removed while public. The later effective loss
    // deletes both the pointer and the full Topic exception by FK cascade.
    f.set_visibility(false).await;
    assert!(f.pointer(&pool, f.viewer).await.is_none());
    assert!(
        roles::topic_positions(&pool, f.org, f.channel, f.viewer)
            .await
            .is_empty()
    );
}

#[fukulow_test::test]
async fn replacement_grant_retries_after_rollback(pool: PgPool) {
    let f = Shared::private(&pool, 100).await;
    f.post(Some("Topic")).await;
    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;
    let original = f.pointer(&pool, f.viewer).await.unwrap();
    f.set_visibility(false).await;
    let mut discarded = scoped(&f.runtime, f.org).await;
    visibility(&mut discarded, f.org, f.channel, true).await;
    let pending_id: Uuid = sqlx::query_scalar(
        "SELECT snapshot_id FROM channel_read_positions WHERE (organization_id,channel_id,member_id)=($1,$2,$3)"
    ).bind(f.org).bind(f.channel).bind(f.viewer).fetch_one(&mut *discarded).await.unwrap();
    assert_ne!(pending_id, original.1);
    assert!(f.list().await.is_null());
    discarded.rollback().await.unwrap();
    assert!(f.pointer(&pool, f.viewer).await.is_none());
    f.post(Some("Topic")).await;
    f.set_visibility(true).await;
    let next = f.pointer(&pool, f.viewer).await.unwrap();
    assert_eq!(next.0, 2);
    assert_ne!(next.1, pending_id);
    assert_ne!(next.1, original.1);
    assert_eq!(f.list().await["unread_count"], 0);
    f.counts_check(&pool).await;
}

#[fukulow_test::test]
async fn paused_topic_mark_respects_regrant(pool: PgPool) {
    for (phase, lose_access) in [
        ("before_watermark", false),
        ("before_watermark", true),
        ("barrier", false),
        ("barrier", true),
    ] {
        let f = Shared::private(&pool, 100).await;
        let topic = f.post(Some("Original")).await;
        switch(&pool, f.org, true).await;
        f.set_visibility(true).await;
        let before = f.pointer(&pool, f.viewer).await.unwrap();
        let gate = if phase == "barrier" {
            crate::messages::tests::history::pause_mark_watermark(f.channel)
        } else {
            GATES.register((f.viewer, phase))
        };
        let marking = tokio::spawn({
            let (app, reader, channel) = (f.app.clone(), f.reader.clone(), f.channel);
            async move {
                request(
                    &app,
                    "PUT",
                    &format!(
                        "/api/v1/channels/{channel}/topics/{}/read",
                        topic["topic_id"].as_str().unwrap()
                    ),
                    &reader,
                    json!({"read_seq":i64::MAX}),
                )
                .await
            }
        });
        gate.entered().await;
        f.set_visibility(false).await;
        if !lose_access {
            f.set_visibility(true).await;
            let after = f.pointer(&pool, f.viewer).await.unwrap();
            assert_eq!(after.0, before.0);
            assert_ne!(after.1, before.1);
            f.post(Some("Original")).await;
        }
        let stored = physical(&pool, f.org).await;
        gate.release();
        let response = marking.await.unwrap();
        if lose_access {
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
        } else {
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(body(response).await["read_seq"], before.0);
            assert_eq!(f.list().await["unread_count"], 1);
        }
        assert_eq!(physical(&pool, f.org).await, stored);
    }
}

#[fukulow_test::test]
async fn grant_send_exposes_complete_baseline(pool: PgPool) {
    for grant_first in [false, true] {
        for commit_first in [false, true] {
            let f = Shared::private(&pool, 100).await;
            roles::grant(&pool, f.org, f.channel, f.viewer).await;
            f.reader_post(Some("Own")).await;
            f.post(Some("Other")).await;
            roles::revoke(&pool, f.org, f.channel, f.viewer).await;
            switch(&pool, f.org, true).await;
            if grant_first {
                let mut granting = scoped(&f.runtime, f.org).await;
                visibility(&mut granting, f.org, f.channel, true).await;
                let sending = tokio::spawn({
                    let (app, token, channel) = (f.app.clone(), f.sender.clone(), f.channel);
                    async move { post(&app, &token, channel, Some("Own")).await }
                });
                wait_for(&pool, "%channels%FOR SHARE%").await;
                assert!(f.list().await.is_null());
                if commit_first {
                    granting.commit().await.unwrap();
                } else {
                    granting.rollback().await.unwrap();
                }
                assert_eq!(sending.await.unwrap()["created_seq"], 3);
                if !commit_first {
                    assert!(f.list().await.is_null());
                    f.set_visibility(true).await;
                }
            } else {
                let key = Uuid::new_v4();
                let pending = ambiguous_commit(key);
                assert_eq!(
                    send(
                        &f.app,
                        &f.sender,
                        f.channel,
                        json!({"client_message_id":key,"body":"Pending","topic_name":"Own"})
                    )
                    .await
                    .status(),
                    StatusCode::INTERNAL_SERVER_ERROR
                );
                let sending = pending.await.unwrap();
                let granting = tokio::spawn({
                    let (runtime, org, channel) = (f.runtime.clone(), f.org, f.channel);
                    async move {
                        let mut granting = scoped(&runtime, org).await;
                        visibility(&mut granting, org, channel, true).await;
                        granting
                    }
                });
                wait_for(&pool, "UPDATE channels SET visibility%").await;
                assert!(f.list().await.is_null());
                if commit_first {
                    sending.commit().await.unwrap();
                } else {
                    sending.rollback().await.unwrap();
                }
                let granting = granting.await.unwrap();
                assert!(f.list().await.is_null());
                granting.commit().await.unwrap();
            }
            let baseline = if grant_first == commit_first { 2 } else { 3 };
            assert_eq!(
                f.pointer(&pool, f.viewer).await.map(|p| (p.0, p.2)),
                Some((baseline, true))
            );
            let expected_unread = i64::from(grant_first && commit_first);
            let page = topics(&f.app, &f.reader, f.channel).await;
            assert_eq!(page["topics"].as_array().unwrap().len(), 2);
            for row in page["topics"].as_array().unwrap() {
                assert_eq!(row["read_seq"], baseline);
                let count = if row["name"] == "Own" {
                    expected_unread
                } else {
                    0
                };
                assert_eq!(row["unread_count"], count);
            }
            assert_eq!(f.list().await["unread_count"], expected_unread);
            f.post(Some("Other")).await;
            assert_eq!(f.list().await["unread_count"], expected_unread + 1);
            f.counts_check(&pool).await;
        }
    }
}

#[fukulow_test::test]
async fn shared_mark_and_revoke_serialize_without_recreating_exception(pool: PgPool) {
    let f = Shared::private(&pool, 100).await;
    let topic = f.post(Some("Topic")).await;
    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;
    roles::grant(&pool, f.org, f.channel, f.viewer).await;
    f.set_visibility(false).await;
    assert!(f.pointer(&pool, f.viewer).await.is_some());
    f.post(Some("Topic")).await;

    let commit = GATES.register((f.viewer, "before_commit"));
    let mark_task = tokio::spawn({
        let (app, reader, channel) = (f.app.clone(), f.reader.clone(), f.channel);
        async move { mark(&app, &reader, channel, topic["topic_id"].as_str(), 2).await }
    });
    commit.entered().await;
    let loss_task = tokio::spawn({
        let (runtime, org, channel, viewer) = (f.runtime.clone(), f.org, f.channel, f.viewer);
        async move {
            let mut loss = scoped(&runtime, org).await;
            sqlx::query("DELETE FROM channel_members WHERE (organization_id,channel_id,member_id)=($1,$2,$3)")
                .bind(org).bind(channel).bind(viewer).execute(&mut *loss).await.unwrap();
            loss.commit().await.unwrap();
        }
    });
    wait_for(&pool, "DELETE FROM channel_members%").await;
    assert!(
        roles::topic_positions(&pool, f.org, f.channel, f.viewer)
            .await
            .is_empty()
    );
    commit.release();
    assert_eq!(mark_task.await.unwrap()["read_seq"], 2);
    loss_task.await.unwrap();
    assert!(f.pointer(&pool, f.viewer).await.is_none());
    assert!(
        roles::topic_positions(&pool, f.org, f.channel, f.viewer)
            .await
            .is_empty()
    );
    assert!(f.list().await.is_null());
    f.counts_check(&pool).await;
}
