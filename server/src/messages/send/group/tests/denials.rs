use super::*;
use crate::test_support::{Blocked, Count, wait_blocked};

#[fukulow_test::test]
async fn group_omits_denied_mentions(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let denied = Uuid::new_v4();
    member(&f.admin, f.scope.0, denied).await;
    f.role(denied, "guest").await;
    let text = format!("@{{member:{}}} @{{member:{denied}}}", f.peer);
    let [mixed, plain]: [_; 2] = f
        .run(vec![f.send(&text), f.send("no Mentions")])
        .await
        .try_into()
        .unwrap();
    let (mixed, plain) = (mixed.unwrap(), plain.unwrap());
    assert_eq!((mixed.created_seq, plain.created_seq), (1, 2));
    assert_eq!(mixed.body, Some(text));
    let [mention]: [_; 1] = mixed.mentions.unwrap().try_into().unwrap();
    assert_eq!(mention.member_id, f.peer);
    assert_eq!(mention.name, "Member");
    assert!(plain.mentions.unwrap().is_empty());
    let persisted: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT message_id, member_id FROM message_mentions WHERE organization_id=$1 AND channel_id=$2",
    )
    .bind(f.scope.0)
    .bind(f.scope.1)
    .fetch_all(&f.admin)
    .await
    .unwrap();
    assert_eq!(persisted, vec![(mixed.id, f.peer)]);
}

#[fukulow_test::test]
async fn group_denies_foreign_missing_channel_and_unavailable_organization(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let other = organization(&f.admin).await;
    let foreign_channel = Uuid::new_v4();
    member(&f.admin, other, f.sender).await;
    channel(&f.admin, other, foreign_channel, f.sender, false).await;

    for destination in [Uuid::new_v4(), foreign_channel] {
        let mut result = run(&f.state, (f.scope.0, destination), vec![f.send("hidden")]).await;
        denial(result.pop().unwrap(), 404, "channel not found").await;
        assert!(f.run(vec![f.send("authorized")]).await[0].is_ok());
    }
    let missing_org = Uuid::new_v4();
    let mut result = run(
        &f.state,
        (missing_org, f.scope.1),
        vec![f.send("unavailable")],
    )
    .await;
    denial(result.pop().unwrap(), 404, "organization_unavailable").await;
    assert!(f.run(vec![f.send("available")]).await[0].is_ok());
    assert_eq!(f.counts().await.0, 3);
    let mut foreign_control = run(
        &f.state,
        (other, foreign_channel),
        vec![f.send("available there")],
    )
    .await;
    assert_eq!(foreign_control.pop().unwrap().unwrap().created_seq, 1);
}

#[fukulow_test::test]
async fn group_denies_stale_and_inactive_membership_gaplessly(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let mut stale = make_send(f.peer, Uuid::new_v4(), "stale membership");
    stale.sender.1 = 1;
    let [first, rejected, last, peer]: [_; 4] = f
        .run(vec![
            f.send("aa"),
            stale,
            f.send("bb"),
            make_send(f.peer, Uuid::new_v4(), "cc"),
        ])
        .await
        .try_into()
        .unwrap();
    assert_eq!(first.unwrap().created_seq, 1);
    denial(rejected, 404, "organization_unavailable").await;
    assert_eq!(last.unwrap().created_seq, 2);
    assert_eq!(peer.unwrap().created_seq, 3);

    sqlx::query(
        "UPDATE users SET deactivated_at=clock_timestamp() WHERE organization_id=$1 AND id=$2",
    )
    .bind(f.scope.0)
    .bind(f.peer)
    .execute(&f.admin)
    .await
    .unwrap();
    let [a, denied, b]: [_; 3] = f
        .run(vec![
            f.send("dd"),
            make_send(
                f.peer,
                Uuid::new_v4(),
                &format!("denied @{{member:{}}}", f.sender),
            ),
            f.send("ee"),
        ])
        .await
        .try_into()
        .unwrap();
    assert_eq!(a.unwrap().created_seq, 4);
    denial(denied, 404, "organization_unavailable").await;
    assert_eq!(b.unwrap().created_seq, 5);
    assert_eq!(f.counts().await, (5, 5, 5, 0, 5));
}

#[fukulow_test::test]
async fn group_denies_private_nonmembers_including_owner_and_admin(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let private = Uuid::new_v4();
    channel(&f.admin, f.scope.0, private, f.sender, true).await;
    f.role(f.sender, "owner").await;
    for role in ["member", "owner", "admin"] {
        f.role(f.peer, role).await;
        let [denied, allowed]: [_; 2] = run(
            &f.state,
            (f.scope.0, private),
            vec![
                make_send(f.peer, Uuid::new_v4(), "hidden"),
                f.send("authorized"),
            ],
        )
        .await
        .try_into()
        .unwrap();
        denial(denied, 404, "channel not found").await;
        assert!(allowed.is_ok(), "{role}");
    }
    let rows = rows(&f.admin,
        "SELECT to_jsonb(sender) FROM messages WHERE organization_id=$1 AND channel_id=$2 ORDER BY seq",
        (f.scope.0, private)).await;
    assert_eq!(rows, vec![json!(f.sender); 3]);
}

#[fukulow_test::test]
async fn group_denies_ungranted_guest_and_lapsed_replacement(pool: PgPool) {
    let f = Fixture::new(pool).await;
    f.role(f.peer, "guest").await;
    let guest = || make_send(f.peer, Uuid::new_v4(), "Guest");
    let check = async || {
        let [denied, allowed]: [_; 2] = f
            .run(vec![guest(), f.send("Member")])
            .await
            .try_into()
            .unwrap();
        denial(denied, 404, "channel not found").await;
        assert!(allowed.is_ok());
    };
    check().await;
    f.grant(f.peer, 0).await;
    assert!(f.run(vec![guest()]).await[0].is_ok());

    sqlx::query(
        "DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3",
    )
    .bind(f.scope.0)
    .bind(f.scope.1)
    .bind(f.peer)
    .execute(&f.admin)
    .await
    .unwrap();
    check().await;
    f.grant(f.peer, 1).await;
    check().await;
    sqlx::query("UPDATE channel_members SET membership_revision=0 WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3")
        .bind(f.scope.0).bind(f.scope.1).bind(f.peer).execute(&f.admin).await.unwrap();
    assert!(f.run(vec![guest()]).await[0].is_ok());
    assert_eq!(f.counts().await.0, 5);
}

#[fukulow_test::test]
async fn group_visibility_generation_receipt_and_archive_have_stable_precedence(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let private = Uuid::new_v4();
    let scope = (f.scope.0, private);
    channel(&f.admin, scope.0, scope.1, f.sender, true).await;
    let original = f.send("original body");
    let key = original.input.client_message_id;
    let saved = run(&f.state, scope, vec![original])
        .await
        .pop()
        .unwrap()
        .unwrap();
    sqlx::query(
        "UPDATE channels SET archived_at=clock_timestamp() WHERE organization_id=$1 AND id=$2",
    )
    .bind(scope.0)
    .bind(scope.1)
    .execute(&f.admin)
    .await
    .unwrap();

    let mut visible_stale = make_send(f.sender, key, "original body");
    visible_stale.input.history_generation = Some(Uuid::new_v4());
    let mut hidden_stale = make_send(f.peer, key, "original body");
    hidden_stale.input.history_generation = visible_stale.input.history_generation;
    let [hidden, stale, same, changed, fresh]: [_; 5] = run(
        &f.state,
        scope,
        vec![
            hidden_stale,
            visible_stale,
            make_send(f.sender, key, "original body"),
            make_send(f.sender, key, "changed"),
            f.send("brand new"),
        ],
    )
    .await
    .try_into()
    .unwrap();
    denial(hidden, 404, "channel not found").await;
    denial(stale, 409, "history_generation_changed").await;
    assert_eq!(same.unwrap().id, saved.id);
    denial(
        changed,
        409,
        "client message id reused with different body, channel, Topic or reply target",
    )
    .await;
    denial(fresh, 409, "channel_archived").await;
    sqlx::query("UPDATE channels SET archived_at=NULL WHERE organization_id=$1 AND id=$2")
        .bind(scope.0)
        .bind(scope.1)
        .execute(&f.admin)
        .await
        .unwrap();
    let mut allowed = f.send("fresh again");
    allowed.input.history_generation = Some(saved.history_generation);
    assert_eq!(
        run(&f.state, scope, vec![allowed])
            .await
            .pop()
            .unwrap()
            .unwrap()
            .created_seq,
        2
    );
}

#[fukulow_test::test]
async fn group_reads_role_after_wait_and_holds_grant_and_archive_through_commit(pool: PgPool) {
    let f = Fixture::new(pool).await;
    f.grant(f.peer, 0).await;
    let mut role_change = f.admin.begin().await.unwrap();
    sqlx::query("UPDATE users SET role='guest' WHERE organization_id=$1 AND id=$2")
        .bind(f.scope.0)
        .bind(f.peer)
        .execute(&mut *role_change)
        .await
        .unwrap();
    sqlx::query(
        "DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3",
    )
    .bind(f.scope.0)
    .bind(f.scope.1)
    .bind(f.peer)
    .execute(&mut *role_change)
    .await
    .unwrap();
    let sending = start(
        &f.state,
        f.scope,
        vec![make_send(f.peer, Uuid::new_v4(), "lost"), f.send("held")],
    );
    wait_blocked(
        &f.admin,
        Blocked::LockQuery("SELECT id,membership_revision,role FROM users%FOR SHARE"),
        Count::AtLeast(1),
        WAIT,
    )
    .await;
    role_change.commit().await.unwrap();
    let [lost, held]: [_; 2] = sending.await.unwrap().try_into().unwrap();
    denial(lost, 404, "channel not found").await;
    assert_eq!(held.unwrap().created_seq, 1);

    f.grant(f.peer, 0).await;
    let first = make_send(f.peer, Uuid::new_v4(), "holds access");
    let gate = crate::messages::commit::pause_commit(first.input.client_message_id);
    let sending = start(&f.state, f.scope, vec![first, f.send("another")]);
    gate.entered().await;
    assert_eq!(f.counts().await.0, 1);
    let revoke = {
        let (org, channel) = f.scope;
        let (admin, peer) = (f.admin.clone(), f.peer);
        tokio::spawn(async move {
            sqlx::query("DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3")
                .bind(org).bind(channel).bind(peer).execute(&admin).await.unwrap();
        })
    };
    wait_blocked(
        &f.admin,
        Blocked::LockQuery("DELETE FROM channel_members%"),
        Count::AtLeast(1),
        WAIT,
    )
    .await;
    let archive = {
        let (org, channel) = f.scope;
        let admin = f.admin.clone();
        tokio::spawn(async move {
            sqlx::query("UPDATE channels SET archived_at=clock_timestamp() WHERE organization_id=$1 AND id=$2")
                .bind(org).bind(channel).execute(&admin).await.unwrap();
        })
    };
    wait_blocked(
        &f.admin,
        Blocked::LockQuery("UPDATE channels SET archived_at%"),
        Count::AtLeast(1),
        WAIT,
    )
    .await;
    assert!(!sending.is_finished());
    gate.release();
    assert!(sending.await.unwrap().iter().all(Result::is_ok));
    revoke.await.unwrap();
    archive.await.unwrap();
    let [hidden, archived]: [_; 2] = f
        .run(vec![
            make_send(f.peer, Uuid::new_v4(), "lost"),
            f.send("archived"),
        ])
        .await
        .try_into()
        .unwrap();
    denial(hidden, 404, "channel not found").await;
    denial(archived, 409, "channel_archived").await;
    assert_eq!(f.counts().await.0, 3);
}

#[fukulow_test::test]
async fn fifo_group_singleton_rechecks_access_after_charge(pool: PgPool) {
    use crate::messages::{
        send::preparation::pause_preparation,
        tests::{input, request},
    };
    let f = Fixture::new(pool).await;
    let private = Uuid::new_v4();
    channel(&f.admin, f.scope.0, private, f.sender, true).await;
    let key = Uuid::new_v4();
    let gate = pause_preparation(key);
    let app = crate::app(f.state.clone(), Default::default());
    let limiter = f.state.message_delivery.send_limiter.enforce();
    let bucket = (f.scope.0, f.sender);
    let initial = limiter.remaining(bucket);
    let send = {
        let app = app.clone();
        let token = f.token.clone();
        tokio::spawn(async move {
            request(
                &app,
                "POST",
                &format!("/api/v1/channels/{private}/messages"),
                &token,
                input(key, "after charge"),
            )
            .await
        })
    };
    gate.entered().await;
    assert_eq!(limiter.remaining(bucket) + 1, initial);
    sqlx::query(
        "DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3",
    )
    .bind(f.scope.0)
    .bind(private)
    .bind(f.sender)
    .execute(&f.admin)
    .await
    .unwrap();
    gate.release();
    let response = send.await.unwrap();
    assert_eq!(response.status(), 404);
    assert_eq!(body(response).await, json!({"error":"channel not found"}));
    let denied_preflight = request(
        &app,
        "POST",
        &format!("/api/v1/channels/{private}/messages"),
        &f.token,
        input(Uuid::new_v4(), "before charge"),
    )
    .await;
    assert_eq!(denied_preflight.status(), 404);
    assert_eq!(limiter.remaining(bucket) + 1, initial);
    let allowed =
        crate::messages::tests::sent(&app, &f.token, f.scope.1, input(Uuid::new_v4(), "control"))
            .await;
    assert_eq!(allowed["created_seq"], 1);
}
