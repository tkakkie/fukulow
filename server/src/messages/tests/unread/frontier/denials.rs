use super::*;

async fn scoped_change(pool: &PgPool, org: Uuid, member: Uuid, sql: &str) {
    let mut change = scope(pool, org).await;
    sqlx::query(sql)
        .bind(org)
        .bind(member)
        .execute(&mut *change)
        .await
        .unwrap();
    change.commit().await.unwrap();
}

async fn denied_after_access_change(pool: &PgPool, denial: &str) {
    let (app, org, owner_id, channel, owner) = fixture(pool).await;
    let viewer = Uuid::new_v4();
    let viewer_org = if denial == "foreign" {
        organization(pool).await
    } else {
        org
    };
    let token = member(pool, viewer_org, viewer).await;
    let existing = post(&app, &owner, channel, Some("History")).await;
    let topic = existing["topic_id"].as_str().unwrap();
    let runtime = crate::test_app_pool(pool.clone()).await;
    let mut change = scope(&runtime, org).await;
    grant(&mut change, org, channel, owner_id).await;
    match denial {
        "member" | "owner" | "admin" | "stale_grant" => {
            set_visibility(&mut change, org, channel, "private").await;
        }
        _ => {}
    }
    change.commit().await.unwrap();
    match denial {
        "owner" | "admin" => {
            // A real Role change re-runs access reconciliation with no usable grant.
            let mut change = scope(&runtime, org).await;
            sqlx::query("UPDATE users SET role=$3 WHERE organization_id=$1 AND id=$2")
                .bind(org)
                .bind(viewer)
                .bind(denial)
                .execute(&mut *change)
                .await
                .unwrap();
            change.commit().await.unwrap();
        }
        "guest" | "revoked" => {
            scoped_change(
                &runtime,
                org,
                viewer,
                "UPDATE users SET role='guest' WHERE organization_id=$1 AND id=$2",
            )
            .await;
            if denial == "revoked" {
                let mut change = scope(&runtime, org).await;
                grant(&mut change, org, channel, viewer).await;
                change.commit().await.unwrap();
                assert_eq!(positions(pool, org, channel, viewer).await.len(), 2);
                let mut change = scope(&runtime, org).await;
                revoke(&mut change, org, channel, viewer).await;
                change.commit().await.unwrap();
            }
        }
        "inactive" | "stale_grant" => {
            let mut change = scope(&runtime, org).await;
            grant(&mut change, org, channel, viewer).await;
            change.commit().await.unwrap();
            scoped_change(
                &runtime,
                org,
                viewer,
                "UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2",
            )
            .await;
            if denial == "stale_grant" {
                scoped_change(
                    &runtime,
                    org,
                    viewer,
                    "UPDATE users SET deactivated_at=NULL WHERE organization_id=$1 AND id=$2",
                )
                .await;
            } else {
                let mut change = scope(&runtime, org).await;
                grant(&mut change, org, channel, viewer).await;
                change.commit().await.unwrap();
            }
        }
        _ => {}
    }

    // The control can mark both scopes. The denials leave both Members' full
    // tuples unchanged, including counters and revision.
    assert_eq!(mark(&app, &owner, channel, None, 1).await["read_seq"], 1);
    assert_eq!(
        mark(&app, &owner, channel, Some(topic), 1).await["read_seq"],
        1
    );
    let control = positions(pool, org, channel, owner_id).await;
    assert_eq!(control.len(), 2);
    assert!(positions(pool, org, channel, viewer).await.is_empty());
    for (method, suffix) in [
        ("PUT", "read".into()),
        ("PUT", format!("topics/{topic}/read")),
        ("GET", "topics".into()),
    ] {
        let response = request(
            &app,
            method,
            &format!("/api/v1/channels/{channel}/{suffix}"),
            &token,
            json!({"read_seq":1}),
        )
        .await;
        assert_eq!(
            response.status(),
            StatusCode::NOT_FOUND,
            "{denial}: {suffix}"
        );
        let error = if denial == "inactive" {
            "organization_unavailable"
        } else {
            "channel not found"
        };
        assert_eq!(body(response).await, json!({"error":error}));
    }
    assert!(positions(pool, org, channel, viewer).await.is_empty());
    assert_eq!(positions(pool, org, channel, owner_id).await, control);
}

#[fukulow_test::test]
async fn denies_private_nonmember(pool: PgPool) {
    denied_after_access_change(&pool, "member").await;
}

#[fukulow_test::test]
async fn denies_ungranted_private_owner(pool: PgPool) {
    denied_after_access_change(&pool, "owner").await;
}

#[fukulow_test::test]
async fn denies_ungranted_private_admin(pool: PgPool) {
    denied_after_access_change(&pool, "admin").await;
}

#[fukulow_test::test]
async fn denies_ungranted_public_guest(pool: PgPool) {
    denied_after_access_change(&pool, "guest").await;
}

#[fukulow_test::test]
async fn denies_stale_grant(pool: PgPool) {
    denied_after_access_change(&pool, "stale_grant").await;
}

#[fukulow_test::test]
async fn denies_inactive_member(pool: PgPool) {
    denied_after_access_change(&pool, "inactive").await;
}

#[fukulow_test::test]
async fn denies_revoked_grant(pool: PgPool) {
    denied_after_access_change(&pool, "revoked").await;
}

#[fukulow_test::test]
async fn denies_foreign_organization(pool: PgPool) {
    denied_after_access_change(&pool, "foreign").await;
}

#[fukulow_test::test]
async fn denies_stale_member_revision(pool: PgPool) {
    let (app, org, _, channel, owner) = fixture(&pool).await;
    let viewer = Uuid::new_v4();
    let token = member(&pool, org, viewer).await;
    let stale = super::super::super::membership::captured_auth(&pool, &token).await;
    let topic = post(&app, &owner, channel, Some("Before")).await;
    let runtime = crate::test_app_pool(pool.clone()).await;
    scoped_change(
        &runtime,
        org,
        viewer,
        "UPDATE users SET deactivated_at=now() WHERE organization_id=$1 AND id=$2",
    )
    .await;
    scoped_change(
        &runtime,
        org,
        viewer,
        "UPDATE users SET deactivated_at=NULL WHERE organization_id=$1 AND id=$2",
    )
    .await;
    post(&app, &owner, channel, Some("Before")).await;
    let baseline = positions(&pool, org, channel, viewer).await;
    assert_eq!(baseline.len(), 2);
    let topic_id = topic["topic_id"].as_str().unwrap();
    let response = mark_topic_read(
        State(AppState::for_test(pool.clone()).await),
        stale,
        Ok(Path((org, channel, topic_id.parse().unwrap()))),
        ApiJson(MarkReadRequest {
            history_generation: None,
            read_seq: 2,
        }),
    )
    .await
    .unwrap_err()
    .into_response();
    assert_eq!(
        body(response).await,
        json!({"error":"organization_unavailable"})
    );
    assert_eq!(positions(&pool, org, channel, viewer).await, baseline);
    assert_eq!(
        mark(&app, &token, channel, Some(topic_id), 2).await["read_seq"],
        2
    );
}

#[fukulow_test::test]
async fn foreign_topic_marks_preserve_positions(pool: PgPool) {
    let (app, org, owner_id, channel, owner) = fixture(&pool).await;
    let other_channel = Uuid::new_v4();
    super::super::super::channel(&pool, org, other_channel, owner_id, false).await;
    let (foreign_app, foreign_org, foreign_member, foreign_channel, foreign_owner) =
        fixture(&pool).await;
    let viewer = Uuid::new_v4();
    let token = member(&pool, org, viewer).await;
    let local = post(&app, &owner, channel, Some("Local")).await;
    let other = post(&app, &owner, other_channel, Some("Other Channel")).await;
    let foreign = post(
        &foreign_app,
        &foreign_owner,
        foreign_channel,
        Some("Foreign"),
    )
    .await;
    let local_id = local["topic_id"].as_str().unwrap();
    // Mark both scopes at zero to materialize any Topic position created after admission.
    for (channel, topic) in [(channel, &local), (other_channel, &other)] {
        assert_eq!(
            mark(&app, &token, channel, topic["topic_id"].as_str(), 0).await["read_seq"],
            0
        );
    }
    assert_eq!(
        mark(
            &foreign_app,
            &foreign_owner,
            foreign_channel,
            foreign["topic_id"].as_str(),
            0
        )
        .await["read_seq"],
        0
    );

    let snapshot = || async {
        tokio::join!(
            positions(&pool, org, channel, viewer),
            positions(&pool, org, other_channel, viewer),
            positions(&pool, foreign_org, foreign_channel, foreign_member)
        )
    };
    let before = snapshot().await;
    assert_eq!([before.0.len(), before.1.len(), before.2.len()], [2, 2, 2]);
    for denied in [&other, &foreign] {
        let id = denied["topic_id"].as_str().unwrap();
        let response = request(
            &app,
            "PUT",
            &format!("/api/v1/channels/{channel}/topics/{id}/read"),
            &token,
            json!({"read_seq":1}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(body(response).await, json!({"error":"topic_not_found"}));
        assert_eq!(snapshot().await, before, "{id}");
    }
    assert_eq!(
        mark(&app, &token, channel, Some(local_id), 1).await["read_seq"],
        1
    );
    let (local_after, other_after, foreign_after) = snapshot().await;
    let mut local_expected = before.0;
    let row = local_expected
        .iter_mut()
        .find(|row| row["topic_id"] == local_id)
        .unwrap();
    row["read_seq"] = json!(1);
    row["read_ordinal"] = json!(1);
    assert_eq!(local_after, local_expected);
    assert_eq!(other_after, before.1);
    assert_eq!(foreign_after, before.2);
}
