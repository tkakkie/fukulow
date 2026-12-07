use super::*;
use crate::messages::tests::authors::{grant, revoke};
use crate::test_support::{Blocked, Count, wait_blocked};
use sqlx::PgConnection;
use std::time::Duration;

type Term = (String, Uuid, String, String);

async fn terms_in(
    tx: &mut PgConnection,
    org: Uuid,
    message: Uuid,
) -> Result<Vec<Term>, sqlx::Error> {
    sqlx::query_as(
        "SELECT term, channel_id, created_at::text, xmin::text FROM message_search_terms
         WHERE organization_id=$1 AND message_id=$2 ORDER BY term",
    )
    .bind(org)
    .bind(message)
    .fetch_all(tx)
    .await
}

async fn terms(f: &Fixture, message: Uuid) -> Vec<Term> {
    crate::database::organization_read_only(&f.pools.app, f.org, async |tx| {
        terms_in(tx, f.org, message).await
    })
    .await
    .unwrap()
}

fn grams(terms: &[Term]) -> Vec<&str> {
    terms.iter().map(|term| term.0.as_str()).collect()
}

#[fukulow_test::test]
async fn send_and_idempotent_resend_match_existing_search_term_insertion(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let long_body: String = (0x20000..0x20000 + 4000)
        .map(|scalar| char::from_u32(scalar).unwrap())
        .collect();
    let without_xmin = |rows: Vec<Term>| {
        rows.into_iter()
            .map(|(term, channel, created_at, _)| (term, channel, created_at))
            .collect::<Vec<_>>()
    };

    for text in [
        "  AbAbA\\%_ \n",
        "ＦＵＫＵのｶﾀｶﾅにか\u{3099}、Straße",
        &long_body,
        "界",
    ] {
        let input = input(Uuid::new_v4(), text);
        let message = sent(&f.app, &f.token, f.public, input.clone()).await;
        assert_eq!(message["body"], text);
        let message_id = id(&message);
        let indexed = terms(&f, message_id).await;
        assert_eq!(sent(&f.app, &f.token, f.public, input).await, message);
        assert_eq!(terms(&f, message_id).await, indexed);

        let mut tx = f.pools.admin.begin().await.unwrap();
        sqlx::query("DELETE FROM message_search_terms WHERE organization_id=$1 AND message_id=$2")
            .bind(f.org)
            .bind(message_id)
            .execute(&mut *tx)
            .await
            .unwrap();
        D3rEngine::insert_terms(&mut tx, f.org, &[message_id])
            .await
            .unwrap();
        let reindexed = terms_in(&mut tx, f.org, message_id).await.unwrap();
        assert_eq!(without_xmin(indexed), without_xmin(reindexed));
        tx.rollback().await.unwrap();
    }
}

#[fukulow_test::test]
async fn search_terms_follow_send_and_move_and_never_return_deleted_messages(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let key = Uuid::new_v4();
    let extracted = EXTRACTED_TERMS.register(key);
    let mut holder = f.pools.admin.begin().await.unwrap();
    commit::lock(&mut holder, f.org, f.public, false)
        .await
        .unwrap();
    let blocker = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    let send = {
        let (app, token, channel) = (f.app.clone(), f.token.clone(), f.public);
        tokio::spawn(async move { sent(&app, &token, channel, input(key, "Ababa")).await })
    };

    extracted.entered().await;
    wait_blocked(
        &f.pools.admin,
        Blocked::LockQueryBehind("%pg_advisory_xact_lock(%", blocker),
        Count::Exactly(1),
        Duration::from_secs(5),
    )
    .await;
    holder.commit().await.unwrap();
    let sent = send.await.unwrap();
    let message = id(&sent);
    let initial = terms(&f, message).await;
    assert_eq!(grams(&initial), ["ab", "aba", "ba", "bab"]);
    let first = page(&f, &f.token, "aba", Some(f.public), None).await;
    assert_eq!(first["hits"][0]["message"], sent);

    let response = request(
        &f.app,
        "POST",
        &format!("/api/v1/channels/{}/messages/{message}/move", f.public),
        &f.token,
        json!({"operation_id":Uuid::new_v4(),"topic_name":"Planning","expected_version":1}),
    )
    .await;
    let status = response.status();
    let moved = body(response).await;
    assert_eq!(status, StatusCode::OK, "{moved}");
    let after_move = page(&f, &f.token, "aba", Some(f.public), None).await;
    assert!(after_move["hits"][0]["message"]["topic_id"].is_string());
    assert_eq!(after_move["hits"][0]["message"]["version"], 2);
    assert_eq!(terms(&f, message).await, initial);

    // Leave stale terms deliberately to exercise the query's deletion recheck.
    crate::database::organization(&f.pools.app, f.org, async |tx: &mut PgConnection| {
        sqlx::query("UPDATE messages SET deleted=true WHERE organization_id=$1 AND id=$2")
            .bind(f.org)
            .bind(message)
            .execute(tx)
            .await
    })
    .await
    .unwrap();
    assert_eq!(terms(&f, message).await, initial);
    assert!(ids(&page(&f, &f.token, "aba", None, None).await).is_empty());
}

#[fukulow_test::test]
async fn search_selective_driving_term_preserves_move_without_reindexing(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let message = id(&f.post(f.public, "開発 ticket42").await);
    f.post(f.public, "開発 ticket4").await;
    let initial = terms(&f, message).await;
    let before = page(&f, &f.token, "開発 ticket42", None, None).await;
    assert_eq!(ids(&before), [message]);
    assert!(before["hits"][0]["message"]["topic_id"].is_null());

    let response = request(
        &f.app,
        "POST",
        &format!("/api/v1/channels/{}/messages/{message}/move", f.public),
        &f.token,
        json!({"operation_id":Uuid::new_v4(),"topic_name":"Planning","expected_version":1}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let after = page(&f, &f.token, "開発 ticket42", None, None).await;
    assert_eq!(ids(&after), [message]);
    assert!(after["hits"][0]["message"]["topic_id"].is_string());
    assert_eq!(terms(&f, message).await, initial);
}

#[fukulow_test::test]
async fn search_terms_reject_a_message_from_another_channel(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let other = f.channel(false).await;
    let message = id(&f.post(f.public, "needle").await);
    let error = crate::database::organization(&f.pools.app, f.org, async |tx| {
        sqlx::query(
            "INSERT INTO message_search_terms (organization_id, channel_id, term, created_at, message_id)
             VALUES ($1, $2, 'nee', now(), $3)",
        )
        .bind(f.org)
        .bind(other)
        .bind(message)
        .execute(tx)
        .await
    })
    .await
    .unwrap_err();
    assert!(
        error
            .as_database_error()
            .unwrap()
            .is_foreign_key_violation()
    );
}

#[fukulow_test::test]
async fn search_terms_roll_back_with_send_before_commit(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let client_id = Uuid::new_v4();
    let pending = crate::messages::commit::ambiguous_commit(client_id);
    let app = f.app.clone();
    let token = f.token.clone();
    let channel = f.public;
    let send = tokio::spawn(async move {
        request(
            &app,
            "POST",
            &format!("/api/v1/channels/{channel}/messages"),
            &token,
            input(client_id, "needle"),
        )
        .await
    });
    let mut tx = pending.await.unwrap();
    let message = sqlx::query_scalar(
        "SELECT id FROM messages WHERE organization_id=$1 AND client_message_id=$2",
    )
    .bind(f.org)
    .bind(client_id)
    .fetch_one(tx.connection().unwrap())
    .await
    .unwrap();
    assert!(
        !terms_in(tx.connection().unwrap(), f.org, message)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(terms(&f, message).await.is_empty());
    tx.rollback().await.unwrap();
    assert_eq!(
        send.await.unwrap().status(),
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert!(terms(&f, message).await.is_empty());
    assert!(ids(&page(&f, &f.token, "needle", None, None).await).is_empty());

    let retried = sent(&f.app, &f.token, f.public, input(client_id, "needle")).await;
    assert_eq!(
        ids(&page(&f, &f.token, "needle", None, None).await),
        [id(&retried)]
    );
}

#[fukulow_test::test]
async fn search_permission_only_changes_preserve_terms_and_change_visibility(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let private = f.channel(true).await;
    let message = id(&f.post(private, "needle").await);
    let caller = Uuid::new_v4();
    let token = member(&f.pools.admin, f.org, caller).await;
    let before = terms(&f, message).await;
    assert!(!before.is_empty());
    assert!(ids(&page(&f, &token, "needle", None, None).await).is_empty());
    grant(&f.pools.admin, f.org, private, caller).await;
    assert_eq!(
        ids(&page(&f, &token, "needle", None, None).await),
        [message]
    );
    revoke(&f.pools.admin, f.org, private, caller).await;
    assert!(ids(&page(&f, &token, "needle", None, None).await).is_empty());
    assert_eq!(terms(&f, message).await, before);
}

#[fukulow_test::test(migrations = false)]
async fn search_migration_backfills_live_messages_in_each_organization_and_forces_rls(
    pool: PgPool,
) {
    let mut previous = sqlx::migrate!();
    previous
        .migrations
        .to_mut()
        .retain(|migration| migration.version < 202611210725);
    previous.run(&pool).await.unwrap();
    let mut orgs = Vec::new();
    for text in ["Straße", "ＦＵＫＵ"] {
        let org = organization(&pool).await;
        let author = Uuid::new_v4();
        let token = member(&pool, org, author).await;
        let public = Uuid::new_v4();
        channel(&pool, org, public, author, false).await;
        let live: Uuid = sqlx::query_scalar(
            "INSERT INTO messages (organization_id, id, channel_id, sender, client_message_id, body, seq, deleted)
             VALUES ($1, gen_random_uuid(), $2, $3, gen_random_uuid(), $4, 1, false),
                    ($1, gen_random_uuid(), $2, $3, gen_random_uuid(), 'removed', 2, true)
             RETURNING id",
        ).bind(org).bind(public).bind(author).bind(text).fetch_one(&pool).await.unwrap();
        seed_legacy_creates(&pool, org, &[public]).await;
        // Sends commit the counter with the Message; #519's backfill check requires it.
        sqlx::query("INSERT INTO channel_message_sequences (organization_id, channel_id, seq) VALUES ($1,$2,2) \
            ON CONFLICT (organization_id, channel_id) DO UPDATE SET seq = 2")
            .bind(org).bind(public).execute(&pool).await.unwrap();
        orgs.push((org, token, text, live));
    }
    sqlx::migrate!().run(&pool).await.unwrap();
    let maintenance_index_absent: bool =
        sqlx::query_scalar("SELECT to_regclass('public.message_search_terms_maintenance') IS NULL")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(maintenance_index_absent);
    let rls: (bool, bool) = sqlx::query_as(
        "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid='message_search_terms'::regclass",
    ).fetch_one(&pool).await.unwrap();
    assert_eq!(rls, (true, true));
    let pools = TestPools::new(pool).await;
    let app = crate::app(
        AppState::with_test_pool(pools.app.clone()),
        crate::ServeOptions {
            search_engine: SearchEngine::configured(Some("d3r")).unwrap(),
            ..Default::default()
        },
    );
    for (org, token, text, live) in orgs {
        let response = get(&app, org, &token, Some(text), None, None).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(ids(&body(response).await), [live]);
        let indexed: Vec<Uuid> = crate::database::organization_read_only(
            &pools.app,
            org,
            async |tx: &mut PgConnection| {
                sqlx::query_scalar("SELECT DISTINCT message_id FROM message_search_terms")
                    .fetch_all(tx)
                    .await
            },
        )
        .await
        .unwrap();
        assert_eq!(indexed, [live]);
    }
}

#[fukulow_test::test]
async fn search_probe_terms_are_complete_for_each_normalized_query_token(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let message = id(&f.post(f.public, "ＡＢＣＤＥ・確認 Straße").await);
    let rows = terms(&f, message).await;
    let indexed = grams(&rows);
    for term in [
        "abc", "bcd", "cde", "確認", "str", "tra", "ras", "ass", "sse",
    ] {
        assert!(indexed.contains(&term), "missing {term} in {indexed:?}");
    }

    for prefix in ["abcde STRASSE", "STRASSE abcde"] {
        let query = format!("{prefix} 確認 e");
        assert_eq!(
            ids(&page(&f, &f.token, &query, Some(f.public), None).await),
            [message]
        );
    }
}

#[fukulow_test::test]
async fn search_keeps_message_in_its_original_channel_after_cross_channel_move_is_denied(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    let other = f.channel(false).await;
    let message = id(&f.post(f.public, "needle move").await);
    let response = request(
        &f.app,
        "POST",
        &format!("/api/v1/channels/{other}/messages/{message}/move"),
        &f.token,
        json!({"operation_id":Uuid::new_v4(),"topic_name":"Planning","expected_version":1}),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert!(ids(&page(&f, &f.token, "needle move", Some(other), None).await).is_empty());
    assert_eq!(
        ids(&page(&f, &f.token, "needle move", Some(f.public), None).await),
        [message]
    );
}
