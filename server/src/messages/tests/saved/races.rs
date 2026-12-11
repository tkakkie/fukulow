use std::time::Duration;

use super::*;
use crate::test_support::{Blocked, Count, wait_blocked};
use sqlx::{Postgres, Transaction};

const WAIT: Duration = Duration::from_secs(4);
const OWNER_LOCK: &str = "SELECT 1 FROM saved_message_owners%FOR UPDATE";
const SAVED_INSERT: &str = "INSERT INTO saved_messages%";
const CLEAR: &str = "WITH scope AS MATERIALIZED%DELETE FROM saved_messages%";

async fn owner_lock(f: &Fixture, actor: Uuid) -> Transaction<'static, Postgres> {
    let mut tx = f.pools.admin.begin().await.unwrap();
    sqlx::query(
        "SELECT 1 FROM saved_message_owners WHERE organization_id=$1 AND member_id=$2 FOR UPDATE",
    )
    .bind(f.org)
    .bind(actor)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx
}

async fn pause_write(f: &Fixture, event: &str) -> Transaction<'static, Postgres> {
    sqlx::raw_sql(&format!(
        "CREATE FUNCTION pause_saved_write() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN PERFORM pg_advisory_xact_lock(1578, 1);
         IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW; END $$;
         CREATE TRIGGER pause_saved_write BEFORE {event} ON saved_messages
         FOR EACH ROW EXECUTE FUNCTION pause_saved_write()"
    ))
    .execute(&f.pools.admin)
    .await
    .unwrap();
    let mut tx = f.pools.admin.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(1578, 1)")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}

fn start(
    f: &Fixture,
    method: &'static str,
    path: String,
    token: &str,
) -> tokio::task::JoinHandle<Response> {
    let app = f.app.clone();
    let token = token.to_owned();
    tokio::spawn(async move { call(&app, method, &path, &token).await })
}

async fn blocked(f: &Fixture, pattern: &str) {
    wait_blocked(
        &f.pools.admin,
        Blocked::LockQuery(pattern),
        Count::Exactly(1),
        WAIT,
    )
    .await;
}

#[fukulow_test::test]
async fn saved_save_can_commit_after_revoke_but_stays_hidden(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (actor, token) = f.member("member").await;
    let private = f.channel(true).await;
    let message = f.post(private, "racing private content").await;
    f.grant(private, actor).await;
    let gate = pause_write(&f, "INSERT").await;
    let saving = start(&f, "PUT", f.target(private, id(&message)), &token);
    blocked(&f, SAVED_INSERT).await;
    tokio::time::timeout(WAIT, f.revoke(private, actor))
        .await
        .unwrap();
    f.view(&token, &[], 0).await;
    gate.commit().await.unwrap();
    no_content(saving.await.unwrap()).await;
    assert_eq!(f.rows(actor).await, [id(&message)]);
    let page = f.view(&token, &[], 1).await;
    no_disclosure(&page, &message);
    f.grant(private, actor).await;
    f.view(&token, &[id(&message)], 0).await;
}

#[fukulow_test::test]
async fn clear_regain_both_commit_orders(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (actor, token) = f.member("member").await;
    let private = f.channel(true).await;
    let message = id(&f.post(private, "regain race").await);
    f.grant(private, actor).await;
    f.save(&token, private, message).await;
    f.revoke(private, actor).await;

    // Regain commits while the DELETE is queued for the owner, before its snapshot.
    let gate = owner_lock(&f, actor).await;
    let clearing = start(&f, "DELETE", f.personal("/unavailable"), &token);
    blocked(&f, OWNER_LOCK).await;
    f.grant(private, actor).await;
    gate.commit().await.unwrap();
    assert_eq!(ok(clearing.await.unwrap()).await, json!({"removed":0}));
    f.view(&token, &[message], 0).await;

    // Keep regain uncommitted until the DELETE has committed its earlier view.
    f.revoke(private, actor).await;
    let mut regain = f.pools.admin.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO channel_members (organization_id,channel_id,member_id,membership_revision)
         SELECT organization_id,$2,id,membership_revision FROM users WHERE organization_id=$1 AND id=$3",
    ).bind(f.org).bind(private).bind(actor).execute(&mut *regain).await.unwrap();
    let gate = pause_write(&f, "DELETE").await;
    let clearing = start(&f, "DELETE", f.personal("/unavailable"), &token);
    blocked(&f, CLEAR).await;
    gate.commit().await.unwrap();
    assert_eq!(ok(clearing.await.unwrap()).await, json!({"removed":1}));
    regain.commit().await.unwrap();
    f.view(&token, &[], 0).await;
    f.save(&token, private, message).await;
    f.view(&token, &[message], 0).await;
}

#[fukulow_test::test]
async fn saved_clear_and_concurrent_put_serialize_at_the_cap(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (actor, token) = f.member("member").await;
    let private = f.channel(true).await;
    let hidden = id(&f.post(private, "removed under owner lock").await);
    let bulk = super::limits::bulk(&f, actor, f.public, 1000, 999).await;
    f.grant(private, actor).await;
    f.save(&token, private, hidden).await;
    f.revoke(private, actor).await;
    let gate = pause_write(&f, "DELETE").await;
    let clearing = start(&f, "DELETE", f.personal("/unavailable"), &token);
    blocked(&f, CLEAR).await;
    let saving = start(&f, "PUT", f.target(f.public, bulk[999]), &token);
    blocked(&f, OWNER_LOCK).await;
    gate.commit().await.unwrap();
    assert_eq!(ok(clearing.await.unwrap()).await, json!({"removed":1}));
    no_content(saving.await.unwrap()).await;
    let rows = f.rows(actor).await;
    assert_eq!(rows.len(), 1000);
    assert!(!rows.contains(&hidden));
    assert!(rows.contains(&bulk[999]));
}

#[fukulow_test::test]
async fn reads_count_omissions_in_same_snapshot(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (actor, token) = f.member("member").await;
    let private = f.channel(true).await;
    let message = id(&f.post(private, "consistent snapshot").await);
    for (suffix, query) in [
        (
            "",
            "SELECT count(*) FROM (%FROM saved_messages s JOIN messages m%",
        ),
        (
            "/ids",
            "SELECT COALESCE(array_agg(message_id%FROM saved_messages s JOIN messages m%",
        ),
    ] {
        f.grant(private, actor).await;
        f.save(&token, private, message).await;
        let mut gate = f.pools.admin.begin().await.unwrap();
        sqlx::query("LOCK TABLE messages IN ACCESS EXCLUSIVE MODE")
            .execute(&mut *gate)
            .await
            .unwrap();
        let reading = start(&f, "GET", f.personal(suffix), &token);
        blocked(&f, query).await;
        f.revoke(private, actor).await;
        gate.commit().await.unwrap();
        let authorized = ok(reading.await.unwrap()).await;
        assert_eq!(authorized["unavailable_count"], 0);
        if suffix.is_empty() {
            assert_eq!(items(&authorized), [message]);
        } else {
            assert_eq!(authorized["message_ids"], json!([message]));
        }
        f.view(&token, &[], 1).await;
    }
}

#[fukulow_test::test]
async fn saved_owner_lock_timeout_preserves_rows_and_earlier_denials(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (actor, token) = f.member("member").await;
    let private = f.channel(true).await;
    let hidden = id(&f.post(private, "retained on contention").await);
    let live = id(&f.post(f.public, "independent send").await);
    f.grant(private, actor).await;
    f.save(&token, private, hidden).await;
    f.revoke(private, actor).await;
    let gate = owner_lock(&f, actor).await;
    let saving = start(&f, "PUT", f.target(f.public, live), &token);
    let clearing = start(&f, "DELETE", f.personal("/unavailable"), &token);
    wait_blocked(
        &f.pools.admin,
        Blocked::LockQuery(OWNER_LOCK),
        Count::Exactly(2),
        WAIT,
    )
    .await;
    f.deny_save(
        actor,
        &token,
        private,
        hidden,
        StatusCode::NOT_FOUND,
        "channel not found",
    )
    .await;
    tokio::time::timeout(
        WAIT,
        sent(
            &f.app,
            &token,
            f.public,
            input(Uuid::new_v4(), "send during owner lock"),
        ),
    )
    .await
    .unwrap();
    for response in [saving.await.unwrap(), clearing.await.unwrap()] {
        assert!(!response.headers().contains_key(header::RETRY_AFTER));
        error(response, StatusCode::SERVICE_UNAVAILABLE, "lock_contention").await;
    }
    gate.commit().await.unwrap();
    assert_eq!(f.rows(actor).await, [hidden]);
    f.clear(&token, 1).await;
    f.save(&token, f.public, live).await;
    f.view(&token, &[live], 0).await;
}
