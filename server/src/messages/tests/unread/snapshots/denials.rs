use super::*;

#[derive(Clone, Copy, Debug)]
enum LostAccess {
    Foreign,
    PrivateMember,
    PrivateOwner,
    PrivateAdmin,
    Guest,
    RevokedGuest,
    Inactive,
    StaleGrant,
}

async fn serves_no_snapshot(pool: &PgPool, case: LostAccess) {
    let f = Shared::private(pool, 101).await;
    let topic = f.post(Some("Topic")).await;
    switch(pool, f.org, true).await;
    f.set_visibility(true).await;
    let peer = f.cohort[0];
    roles::grant(pool, f.org, f.channel, peer).await;
    let peer_pointer = f.pointer(pool, peer).await.unwrap();
    assert_eq!(f.pointer(pool, f.viewer).await.unwrap(), peer_pointer);

    let mut token = f.reader.clone();
    match case {
        LostAccess::Foreign => {
            let org = organization(pool).await;
            token = member(pool, org, Uuid::new_v4()).await;
        }
        LostAccess::PrivateMember | LostAccess::PrivateOwner | LostAccess::PrivateAdmin => {
            if matches!(case, LostAccess::PrivateOwner | LostAccess::PrivateAdmin) {
                let role = if matches!(case, LostAccess::PrivateOwner) {
                    "owner"
                } else {
                    "admin"
                };
                roles::role(pool, f.org, f.viewer, role).await;
            }
            f.set_visibility(false).await;
        }
        LostAccess::Guest | LostAccess::RevokedGuest => {
            if matches!(case, LostAccess::RevokedGuest) {
                roles::grant(pool, f.org, f.channel, f.viewer).await;
            }
            roles::role(pool, f.org, f.viewer, "guest").await;
            if matches!(case, LostAccess::RevokedGuest) {
                assert!(f.pointer(pool, f.viewer).await.is_some());
                roles::revoke(pool, f.org, f.channel, f.viewer).await;
            }
        }
        LostAccess::Inactive | LostAccess::StaleGrant => {
            if matches!(case, LostAccess::StaleGrant) {
                roles::grant(pool, f.org, f.channel, f.viewer).await;
                f.set_visibility(false).await;
            }
            sqlx::query("UPDATE users SET deactivated_at=now() WHERE (organization_id,id)=($1,$2)")
                .bind(f.org)
                .bind(f.viewer)
                .execute(pool)
                .await
                .unwrap();
            if matches!(case, LostAccess::StaleGrant) {
                sqlx::query(
                    "UPDATE users SET deactivated_at=NULL WHERE (organization_id,id)=($1,$2)",
                )
                .bind(f.org)
                .bind(f.viewer)
                .execute(pool)
                .await
                .unwrap();
            }
        }
    }
    assert_eq!(f.pointer(pool, peer).await.unwrap(), peer_pointer);
    if !matches!(case, LostAccess::Foreign) {
        assert!(f.pointer(pool, f.viewer).await.is_none());
    }

    f.post(Some("Topic")).await;
    let t = topic["topic_id"].as_str().unwrap();
    let before = physical(pool, f.org).await;
    let error = if matches!(case, LostAccess::Inactive) {
        "organization_unavailable"
    } else {
        "channel not found"
    };
    for (method, route) in [
        ("GET", "topics".to_owned()),
        ("GET", "timeline".to_owned()),
        ("GET", format!("topics/{t}")),
        ("PUT", "read".to_owned()),
        ("PUT", format!("topics/{t}/read")),
    ] {
        let response = request(
            &f.app,
            method,
            &format!("/api/v1/channels/{}/{route}", f.channel),
            &token,
            json!({"read_seq":i64::MAX}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{case:?} {route}");
        assert_eq!(
            body(response).await,
            json!({"error":error}),
            "{case:?} {route}"
        );
    }
    assert_eq!(physical(pool, f.org).await, before);
    assert_eq!(
        mark(&f.app, &f.sender, f.channel, Some(t), 2).await["read_seq"],
        2
    );
}

#[fukulow_test::test]
async fn shared_read_denies_cross_organization(pool: PgPool) {
    serves_no_snapshot(&pool, LostAccess::Foreign).await;
}
#[fukulow_test::test]
async fn shared_read_denies_private_nonmember(pool: PgPool) {
    serves_no_snapshot(&pool, LostAccess::PrivateMember).await;
}
#[fukulow_test::test]
async fn shared_read_denies_ungranted_private_owner(pool: PgPool) {
    serves_no_snapshot(&pool, LostAccess::PrivateOwner).await;
}
#[fukulow_test::test]
async fn shared_read_denies_ungranted_private_admin(pool: PgPool) {
    serves_no_snapshot(&pool, LostAccess::PrivateAdmin).await;
}
#[fukulow_test::test]
async fn shared_read_denies_ungranted_guest(pool: PgPool) {
    serves_no_snapshot(&pool, LostAccess::Guest).await;
}
#[fukulow_test::test]
async fn shared_read_denies_revoked_guest(pool: PgPool) {
    serves_no_snapshot(&pool, LostAccess::RevokedGuest).await;
}
#[fukulow_test::test]
async fn shared_read_denies_inactive_member(pool: PgPool) {
    serves_no_snapshot(&pool, LostAccess::Inactive).await;
}
#[fukulow_test::test]
async fn shared_read_denies_stale_grant(pool: PgPool) {
    serves_no_snapshot(&pool, LostAccess::StaleGrant).await;
}

#[fukulow_test::test]
async fn shared_mark_denies_stale_membership_revision(pool: PgPool) {
    let f = Shared::private(&pool, 100).await;
    let topic = f.post(Some("Topic")).await;
    let stale = crate::messages::tests::membership::captured_auth(&pool, &f.reader).await;
    sqlx::query("UPDATE users SET deactivated_at=now() WHERE (organization_id,id)=($1,$2)")
        .bind(f.org)
        .bind(f.viewer)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE users SET deactivated_at=NULL WHERE (organization_id,id)=($1,$2)")
        .bind(f.org)
        .bind(f.viewer)
        .execute(&pool)
        .await
        .unwrap();
    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;
    f.post(Some("Topic")).await;
    assert!(f.pointer(&pool, f.viewer).await.is_some());
    let before = physical(&pool, f.org).await;
    let response = mark_topic_read(
        State(AppState::for_test(pool.clone()).await),
        stale,
        Ok(Path((
            f.org,
            f.channel,
            topic["topic_id"].as_str().unwrap().parse().unwrap(),
        ))),
        ApiJson(MarkReadRequest {
            history_generation: None,
            read_seq: i64::MAX,
        }),
    )
    .await
    .unwrap_err()
    .into_response();
    assert_eq!(
        body(response).await,
        json!({"error":"organization_unavailable"})
    );
    assert_eq!(physical(&pool, f.org).await, before);
    assert_eq!(f.mark(Some(&topic), 2).await["read_seq"], 2);
}

#[fukulow_test::test]
async fn shared_mark_denies_foreign_topic(pool: PgPool) {
    let f = Shared::private(&pool, 100).await;
    let local = f.post(Some("Local")).await;
    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;
    f.post(Some("Local")).await;
    let sibling = Uuid::new_v4();
    super::super::super::channel(&pool, f.org, sibling, f.owner, false).await;
    let adjacent = post(&f.app, &f.sender, sibling, Some("Sibling")).await;
    let (app, _, _, channel, sender) = fixture(&pool).await;
    let other_org = post(&app, &sender, channel, Some("Foreign")).await;
    let before = physical(&pool, f.org).await;
    for topic in [adjacent, other_org] {
        let response = request(
            &f.app,
            "PUT",
            &format!(
                "/api/v1/channels/{}/topics/{}/read",
                f.channel,
                topic["topic_id"].as_str().unwrap()
            ),
            &f.reader,
            json!({"read_seq":99}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(body(response).await, json!({"error":"topic_not_found"}));
    }
    assert_eq!(physical(&pool, f.org).await, before);
    assert_eq!(f.mark(Some(&local), 2).await["read_seq"], 2);
}

#[fukulow_test::test]
async fn snapshot_denies_dm_topics_and_dm_nonparticipant(pool: PgPool) {
    let f = Shared::private(&pool, 100).await;
    let topic = f.post(Some("Local")).await;
    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;
    let dm = create_dm(&f.app, &f.sender, f.viewer).await;
    let third = Uuid::new_v4();
    let token = member(&pool, f.org, third).await;
    roles::role(&pool, f.org, third, "admin").await;
    post(&f.app, &f.sender, dm, None).await;
    let before = physical(&pool, f.org).await;
    let response = request(
        &f.app,
        "PUT",
        &format!(
            "/api/v1/channels/{dm}/topics/{}/read",
            topic["topic_id"].as_str().unwrap()
        ),
        &f.reader,
        json!({"read_seq":1}),
    )
    .await;
    assert_eq!(
        body(response).await,
        json!({"error":"dm_topics_not_allowed"})
    );
    let response = request(
        &f.app,
        "PUT",
        &format!("/api/v1/channels/{dm}/read"),
        &token,
        json!({"read_seq":1}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(physical(&pool, f.org).await, before);
    mark(&f.app, &f.reader, dm, None, 1).await;
    let pointers: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM channel_read_positions
        WHERE (organization_id,channel_id)=($1,$2) AND snapshot_id IS NOT NULL",
    )
    .bind(f.org)
    .bind(dm)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(pointers, 0);
}

#[fukulow_test::test]
async fn shared_access_denies_unauthorized_manager_and_inactive_grant_target(pool: PgPool) {
    let f = Shared::private(&pool, 100).await;
    f.post(Some("Local")).await;
    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;
    f.set_visibility(false).await;
    let target = f.cohort[0];
    sqlx::query("UPDATE users SET deactivated_at=now() WHERE (organization_id,id)=($1,$2)")
        .bind(f.org)
        .bind(target)
        .execute(&pool)
        .await
        .unwrap();
    let before = physical(&pool, f.org).await;
    for token in [&f.reader, &f.sender] {
        let response = request(
            &f.app,
            "PATCH",
            &format!("/api/v1/channels/{}/members/{target}", f.channel),
            token,
            json!({"manager":false}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
    assert_eq!(physical(&pool, f.org).await, before);
}

#[fukulow_test::test]
async fn snapshot_rls_acls_and_foreign_keys_reject_untrusted_references(pool: PgPool) {
    let f = Shared::private(&pool, 100).await;
    roles::grant(&pool, f.org, f.channel, f.viewer).await;
    f.reader_post(Some("Prior own")).await;
    roles::revoke(&pool, f.org, f.channel, f.viewer).await;
    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;
    let pointer = f.pointer(&pool, f.viewer).await.unwrap();
    let other_org = organization(&pool).await;
    let mut connection = f.runtime.acquire().await.unwrap();
    for scope in [None, Some(other_org), Some(f.org), None] {
        let mut tx = sqlx::Connection::begin(&mut *connection).await.unwrap();
        if let Some(scope) = scope {
            crate::database::set_organization(&mut tx, scope)
                .await
                .unwrap();
        }
        for table in [
            "unread_snapshots",
            "unread_snapshot_totals",
            "unread_snapshot_own",
        ] {
            let observed: i64 = sqlx::query_scalar(&format!("SELECT count(*) FROM {table}"))
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            assert_eq!(
                observed,
                i64::from(scope == Some(f.org)),
                "{table} {scope:?}"
            );
        }
        tx.commit().await.unwrap();
    }
    drop(connection);
    let before = physical(&pool, f.org).await;
    for sql in [
        "INSERT INTO unread_snapshot_enabled VALUES ($1) RETURNING organization_id",
        "DELETE FROM unread_snapshots WHERE organization_id=$1 RETURNING organization_id",
        "DELETE FROM unread_snapshot_totals WHERE organization_id=$1 RETURNING organization_id",
        "DELETE FROM unread_snapshot_own WHERE organization_id=$1 RETURNING organization_id",
        "DELETE FROM channel_read_positions WHERE organization_id=$1 AND snapshot_id IS NOT NULL RETURNING organization_id",
        "UPDATE channel_read_positions SET snapshot_id=NULL WHERE organization_id=$1 RETURNING organization_id",
        "SELECT $1::uuid FROM unread_snapshot_initialize($1,gen_random_uuid(),0)",
        "SELECT $1::uuid FROM unread_snapshot_convert($1,gen_random_uuid(),gen_random_uuid())",
    ] {
        let mut tx = scoped(&f.runtime, f.org).await;
        let error = sqlx::query_scalar::<_, Uuid>(sql)
            .bind(f.org)
            .fetch_all(&mut *tx)
            .await
            .unwrap_err();
        assert_eq!(
            error.as_database_error().unwrap().code().as_deref(),
            Some("42501"),
            "{sql}: {error}"
        );
        tx.rollback().await.unwrap();
    }
    let mut tx = scoped(&f.runtime, other_org).await;
    let error = sqlx::query("SELECT * FROM unread_snapshot_gc($1,NULL,NULL,NULL)")
        .bind(f.org)
        .execute(&mut *tx)
        .await
        .unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("42501")
    );
    tx.rollback().await.unwrap();
    let mut stale_snapshot = f.runtime.begin().await.unwrap();
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *stale_snapshot)
        .await
        .unwrap();
    crate::database::set_organization(&mut stale_snapshot, f.org)
        .await
        .unwrap();
    let error = sqlx::query("SELECT * FROM unread_snapshot_gc($1,NULL,NULL,NULL)")
        .bind(f.org)
        .execute(&mut *stale_snapshot)
        .await
        .unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("25000")
    );
    stale_snapshot.rollback().await.unwrap();
    assert_eq!(physical(&pool, f.org).await, before);

    let other_member = Uuid::new_v4();
    member(&pool, other_org, other_member).await;
    super::super::super::channel(&pool, other_org, f.channel, other_member, true).await;
    roles::revoke(&pool, other_org, f.channel, other_member).await;
    let another_channel = Uuid::new_v4();
    super::super::super::channel(&pool, f.org, another_channel, f.owner, true).await;
    f.set_visibility(false).await;
    for (org, channel, member, frontier) in [
        (f.org, f.channel, f.viewer, pointer.0 + 1),
        (f.org, another_channel, f.viewer, pointer.0),
        (other_org, f.channel, other_member, pointer.0),
    ] {
        let error = sqlx::query("INSERT INTO channel_read_positions
            (organization_id,channel_id,member_id,membership_revision,initial_seq,read_seq,snapshot_id,snapshot_has_own)
            VALUES ($1,$2,$3,0,$4,$4,$5,false)")
            .bind(org).bind(channel).bind(member).bind(frontier).bind(pointer.1).execute(&pool).await.unwrap_err();
        assert_eq!(
            error.as_database_error().unwrap().constraint(),
            Some("channel_read_positions_snapshot_fk")
        );
    }
}

#[fukulow_test::test]
async fn runtime_access_loss_can_remove_shared_positions(pool: PgPool) {
    let f = Shared::private(&pool, 100).await;
    let topic = f.post(Some("Topic")).await;
    switch(&pool, f.org, true).await;
    f.set_visibility(true).await;

    roles::grant(&pool, f.org, f.channel, f.viewer).await;
    roles::role(&pool, f.org, f.viewer, "guest").await;
    f.post(Some("Topic")).await;
    f.mark(Some(&topic), i64::MAX).await;
    assert!(f.pointer(&pool, f.viewer).await.is_some());
    assert!(
        !roles::topic_positions(&pool, f.org, f.channel, f.viewer)
            .await
            .is_empty()
    );
    let mut tx = scoped(&f.runtime, f.org).await;
    sqlx::query(
        "DELETE FROM channel_members WHERE (organization_id,channel_id,member_id)=($1,$2,$3)",
    )
    .bind(f.org)
    .bind(f.channel)
    .bind(f.viewer)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    assert!(
        roles::position(&pool, f.org, f.channel, f.viewer)
            .await
            .is_none()
    );
    assert!(
        roles::topic_positions(&pool, f.org, f.channel, f.viewer)
            .await
            .is_empty()
    );

    let peer = f.cohort[0];
    assert!(f.pointer(&pool, peer).await.is_some());
    let mut tx = scoped(&f.runtime, f.org).await;
    sqlx::query("UPDATE users SET deactivated_at=now() WHERE (organization_id,id)=($1,$2)")
        .bind(f.org)
        .bind(peer)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert!(
        roles::position(&pool, f.org, f.channel, peer)
            .await
            .is_none()
    );
}
