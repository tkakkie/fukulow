use super::paging::plan_nodes;
use super::*;
use crate::database::InternalError;
use crate::messages::search::{EditTermCounts, d3r::EDIT_TERMS_SQL};
use crate::test_support::{Blocked, Count, wait_blocked};
use sqlx::PgConnection;
use std::time::Duration;

#[derive(Debug, PartialEq, Eq, sqlx::FromRow)]
struct TermRow {
    term: String,
    channel_id: Uuid,
    created_at: String,
    xmin: String,
    ctid: String,
}

async fn terms_in(tx: &mut PgConnection, org: Uuid, message: Uuid) -> Vec<TermRow> {
    sqlx::query_as(
        "SELECT term, channel_id, created_at::text, xmin::text, ctid::text
         FROM message_search_terms WHERE organization_id=$1 AND message_id=$2 ORDER BY term",
    )
    .bind(org)
    .bind(message)
    .fetch_all(tx)
    .await
    .unwrap()
}

async fn terms(f: &Fixture, org: Uuid, message: Uuid) -> Vec<TermRow> {
    crate::database::organization_read_only(&f.pools.app, org, async |tx| {
        Ok::<_, sqlx::Error>(terms_in(tx, org, message).await)
    })
    .await
    .unwrap()
}

fn keys(rows: &[TermRow]) -> Vec<(&str, Uuid, &str)> {
    rows.iter()
        .map(|row| (row.term.as_str(), row.channel_id, row.created_at.as_str()))
        .collect()
}

async fn assert_matches_regeneration(f: &Fixture, message: Uuid, actual: &[TermRow]) {
    let mut tx = begin(f).await;
    remove_terms(tx.connection().unwrap(), f.org, message).await;
    D3rEngine::insert_terms(tx.connection().unwrap(), f.org, &[message])
        .await
        .unwrap();
    let regenerated = terms_in(tx.connection().unwrap(), f.org, message).await;
    assert_eq!(keys(actual), keys(&regenerated));
    tx.rollback().await.unwrap();
}

async fn begin(f: &Fixture) -> commit::Transaction {
    // Give each writer independent admission so both can reach the Message row lock.
    let permit = crate::messages::admission::Admission::new(
        crate::test_support::app_pools(f.pools.app.clone()).send_admitted,
        1,
    )
    .reserve_send(f.org, f.public)
    .unwrap()
    .acquire()
    .await
    .unwrap();
    commit::Transaction::begin(permit, "BEGIN", Some(f.org))
        .await
        .unwrap()
}

async fn remove_terms(tx: &mut PgConnection, org: Uuid, message: Uuid) {
    sqlx::query("DELETE FROM message_search_terms WHERE organization_id=$1 AND message_id=$2")
        .bind(org)
        .bind(message)
        .execute(tx)
        .await
        .unwrap();
}

async fn tombstone(tx: commit::Transaction, org: Uuid, message: Uuid) -> commit::Transaction {
    let (mut tx, _) = SearchEngine::index_fixture_edit(tx, org, message, "")
        .await
        .unwrap();
    let result = sqlx::query("UPDATE messages SET deleted=true WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(message)
        .execute(tx.connection().unwrap())
        .await
        .unwrap();
    assert_eq!(result.rows_affected(), 1);
    tx
}

async fn message_state(f: &Fixture, message: Uuid) -> (String, i64, bool) {
    sqlx::query_as("SELECT body, version, deleted FROM messages WHERE organization_id=$1 AND id=$2")
        .bind(f.org)
        .bind(message)
        .fetch_one(&f.pools.admin)
        .await
        .unwrap()
}

async fn post(f: &Fixture, body: &str) -> Message {
    serde_json::from_value(f.post(f.public, body).await).unwrap()
}

async fn lock_holder_pid(tx: &mut PgConnection) -> i32 {
    sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(tx)
        .await
        .unwrap()
}

async fn wait_message_lock(f: &Fixture, holder: i32) {
    wait_blocked(
        &f.pools.admin,
        Blocked::LockQueryBehind("%FROM messages%FOR UPDATE", holder),
        Count::Exactly(1),
        Duration::from_secs(5),
    )
    .await;
}

#[fukulow_test::test]
async fn edit_term_diff_matches_full_regeneration_and_preserves_retained_rows(pool: PgPool) {
    let f = Fixture::new(pool).await;
    for (scenario, old, new, (deleted, inserted, unchanged)) in [
        ("added only", "ab", "abc", (0, 2, 1)),
        ("removed only", "abc", "ab", (2, 0, 1)),
        ("repeated terms", "ABA", "Ａｂａｂａｂａ", (0, 1, 3)),
        ("unchanged body", "abc", "abc", (0, 0, 3)),
        ("fully replaced body", "abc", "def", (3, 3, 0)),
        ("empty new body", "abc", "", (3, 0, 0)),
    ] {
        let message = post(&f, old).await;
        let before = terms(&f, f.org, message.id).await;
        let (tx, counts) =
            SearchEngine::index_fixture_edit(begin(&f).await, f.org, message.id, new)
                .await
                .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(
            counts,
            EditTermCounts {
                deleted,
                inserted,
                unchanged
            },
            "{scenario}"
        );
        let after = terms(&f, f.org, message.id).await;
        for row in before
            .iter()
            .filter(|row| after.iter().any(|new| new.term == row.term))
        {
            assert!(after.contains(row), "{scenario} rewrote {row:?}");
        }
        assert_matches_regeneration(&f, message.id, &after).await;
    }
}

#[fukulow_test::test]
async fn edit_term_diff_rolls_back_with_message_body_and_version(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let message = post(&f, "abc").await;
    let before = terms(&f, f.org, message.id).await;
    let (mut tx, counts) =
        SearchEngine::index_fixture_edit(begin(&f).await, f.org, message.id, "bcd")
            .await
            .unwrap();
    assert_eq!(
        counts,
        EditTermCounts {
            deleted: 2,
            inserted: 2,
            unchanged: 1
        }
    );
    assert_ne!(
        terms_in(tx.connection().unwrap(), f.org, message.id).await,
        before
    );
    tx.rollback().await.unwrap();

    assert_eq!(terms(&f, f.org, message.id).await, before);
    assert_eq!(
        message_state(&f, message.id).await,
        ("abc".into(), message.version, false)
    );
}

#[fukulow_test::test]
async fn edit_term_diff_aborts_the_transaction_when_a_removed_term_is_missing(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let message = post(&f, "abc").await;
    let removed = sqlx::query(
        "DELETE FROM message_search_terms
         WHERE organization_id=$1 AND channel_id=$2 AND term='ab'
             AND created_at=$3::text::timestamptz AND message_id=$4",
    )
    .bind(f.org)
    .bind(f.public)
    .bind(&message.created_at)
    .bind(message.id)
    .execute(&f.pools.admin)
    .await
    .unwrap();
    assert_eq!(removed.rows_affected(), 1);
    let before = terms(&f, f.org, message.id).await;
    let state = message_state(&f, message.id).await;

    assert!(matches!(
        SearchEngine::index_fixture_edit(begin(&f).await, f.org, message.id, "def").await,
        Err(InternalError::Invariant)
    ));
    assert_eq!(message_state(&f, message.id).await, state);
    assert_eq!(terms(&f, f.org, message.id).await, before);
}

#[fukulow_test::test]
async fn edit_term_delete_plan_uses_the_full_lookup_key(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let message = post(&f, "abc").await;
    bulk(&f, f.public, 2..=501, "abc def", "0 minutes", false).await;
    sqlx::query("ANALYZE message_search_terms")
        .execute(&f.pools.admin)
        .await
        .unwrap();

    let mut tx = begin(&f).await;
    sqlx::raw_sql(&format!("PREPARE edit_explain AS {EDIT_TERMS_SQL}"))
        .execute(tx.connection().unwrap())
        .await
        .unwrap();
    let explain = format!(
        "EXPLAIN (FORMAT JSON) EXECUTE edit_explain('{}', '{}', '{}', '{}', '{{ab,bc,abc}}', '{{bc,cd,bcd}}')",
        f.org, f.public, message.created_at, message.id
    );
    for mode in ["force_custom_plan", "force_generic_plan"] {
        sqlx::query("SELECT set_config('plan_cache_mode', $1, true)")
            .bind(mode)
            .execute(tx.connection().unwrap())
            .await
            .unwrap();
        let plan: Value = sqlx::query_scalar(&explain)
            .persistent(false)
            .fetch_one(tx.connection().unwrap())
            .await
            .unwrap();
        let nodes = plan_nodes(&plan[0]["Plan"]);
        let probes: Vec<_> = nodes
            .iter()
            .filter(|node| node["Index Name"] == "message_search_terms_lookup")
            .collect();
        assert_eq!(probes.len(), 1, "{mode}: {plan}");
        let condition = probes[0]["Index Cond"].as_str().unwrap();
        for key in [
            "organization_id",
            "channel_id",
            "term",
            "created_at",
            "message_id",
        ] {
            assert!(condition.contains(&format!("{key} = ")), "{mode}: {plan}");
        }
        assert!(
            !nodes.iter().any(|node| {
                node["Node Type"] == "Seq Scan" && node["Relation Name"] == "message_search_terms"
            }),
            "{mode}: {plan}"
        );
    }
    sqlx::query("DEALLOCATE edit_explain")
        .execute(tx.connection().unwrap())
        .await
        .unwrap();
    tx.rollback().await.unwrap();
}

#[fukulow_test::test]
async fn concurrent_edits_diff_against_the_preceding_committed_terms(pool: PgPool) {
    let f = Fixture::new(crate::test_support::with_connection_budget(&pool, 10)).await;
    let message = post(&f, "ab").await;
    let (id, version) = (message.id, message.version);
    let mut first = begin(&f).await;
    let second = begin(&f).await;
    let holder = lock_holder_pid(first.connection().unwrap()).await;
    let (first, _) = SearchEngine::index_fixture_edit(first, f.org, id, "abc")
        .await
        .unwrap();

    let org = f.org;
    let edit = tokio::spawn(async move {
        let (second, counts) = SearchEngine::index_fixture_edit(second, org, id, "bcd")
            .await
            .unwrap();
        second.commit().await.unwrap();
        counts
    });
    wait_message_lock(&f, holder).await;
    first.commit().await.unwrap();
    assert_eq!(
        edit.await.unwrap(),
        EditTermCounts {
            deleted: 2,
            inserted: 2,
            unchanged: 1
        }
    );

    assert_eq!(
        message_state(&f, id).await,
        ("bcd".into(), version + 2, false)
    );
    assert_matches_regeneration(&f, id, &terms(&f, org, id).await).await;
}

#[fukulow_test::test]
async fn delete_waiting_for_edit_removes_all_terms_and_search_hits(pool: PgPool) {
    let f = Fixture::new(crate::test_support::with_connection_budget(&pool, 10)).await;
    let message = post(&f, "needle").await;
    let (org, id) = (f.org, message.id);
    assert_eq!(ids(&page(&f, &f.token, "needle", None, None).await), [id]);
    let mut edit = begin(&f).await;
    let delete = begin(&f).await;
    let holder = lock_holder_pid(edit.connection().unwrap()).await;
    let (edit, _) = SearchEngine::index_fixture_edit(edit, org, id, "needle edited")
        .await
        .unwrap();
    let deletion = tokio::spawn(async move {
        tombstone(delete, org, id).await.commit().await.unwrap();
    });
    wait_message_lock(&f, holder).await;
    edit.commit().await.unwrap();
    deletion.await.unwrap();

    assert_eq!(
        message_state(&f, id).await,
        (String::new(), message.version + 2, true)
    );
    assert!(terms(&f, org, id).await.is_empty());
    assert!(ids(&page(&f, &f.token, "needle", None, None).await).is_empty());
}

#[fukulow_test::test]
async fn edit_waiting_for_delete_does_not_recreate_terms(pool: PgPool) {
    let f = Fixture::new(crate::test_support::with_connection_budget(&pool, 10)).await;
    let message = post(&f, "needle").await;
    let (org, id) = (f.org, message.id);
    let mut delete = begin(&f).await;
    let edit = begin(&f).await;
    let holder = lock_holder_pid(delete.connection().unwrap()).await;
    let delete = tombstone(delete, org, id).await;
    let edit_lock = tokio::spawn(SearchEngine::index_fixture_edit(
        edit,
        org,
        id,
        "needle edited",
    ));
    wait_message_lock(&f, holder).await;
    delete.commit().await.unwrap();
    assert!(matches!(
        edit_lock.await.unwrap(),
        Err(InternalError::Db(sqlx::Error::RowNotFound))
    ));

    assert_eq!(
        message_state(&f, id).await,
        (String::new(), message.version + 1, true)
    );
    assert!(terms(&f, org, id).await.is_empty());
}

#[fukulow_test::test]
async fn edit_term_diff_denies_foreign_writes_under_forced_rls(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let message = post(&f, "abx").await;
    let foreign = organization(&f.pools.admin).await;
    let author = Uuid::new_v4();
    member(&f.pools.admin, foreign, author).await;
    channel(&f.pools.admin, foreign, f.public, author, false).await;
    let mut seed = f.pools.admin.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO messages (organization_id, id, channel_id, sender, client_message_id, body, seq, created_at)
         VALUES ($1, $2, $3, $4, gen_random_uuid(), 'abczz', 1, $5::text::timestamptz)",
    )
    .bind(foreign)
    .bind(message.id)
    .bind(message.channel_id)
    .bind(author)
    .bind(&message.created_at)
    .execute(&mut *seed)
    .await
    .unwrap();
    D3rEngine::insert_terms(&mut seed, foreign, &[message.id])
        .await
        .unwrap();
    seed.commit().await.unwrap();

    let foreign_before = terms(&f, foreign, message.id).await;
    assert!(!foreign_before.is_empty());
    let mut tx = begin(&f).await;
    let forced: bool = sqlx::query_scalar(
        "SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid='message_search_terms'::regclass",
    )
    .fetch_one(tx.connection().unwrap())
    .await
    .unwrap();
    assert!(forced);
    let (tx, counts) = SearchEngine::index_fixture_edit(tx, f.org, message.id, "abc")
        .await
        .unwrap();
    assert_eq!(
        counts,
        EditTermCounts {
            deleted: 2,
            inserted: 2,
            unchanged: 1
        }
    );
    tx.commit().await.unwrap();
    let own_after = terms(&f, f.org, message.id).await;
    assert_matches_regeneration(&f, message.id, &own_after).await;
    assert_eq!(terms(&f, foreign, message.id).await, foreign_before);

    assert!(matches!(
        SearchEngine::index_fixture_edit(begin(&f).await, foreign, message.id, "abc").await,
        Err(InternalError::Db(sqlx::Error::RowNotFound))
    ));
    let mut denied = begin(&f).await;
    // Exercise the SQL's RLS protection directly, even if a caller passes the wrong scope.
    let diff = || {
        sqlx::query_as::<_, (i64, i64, i64, i64)>(EDIT_TERMS_SQL)
            .bind(foreign)
            .bind(message.channel_id)
            .bind(&message.created_at)
            .bind(message.id)
            .bind(["abc"].as_slice())
    };
    let counts = diff()
        .bind(Vec::<String>::new())
        .fetch_one(denied.connection().unwrap())
        .await
        .unwrap();
    assert_eq!(counts, (0, 0, 0, 1));
    let error = diff()
        .bind(["def"].as_slice())
        .fetch_one(denied.connection().unwrap())
        .await
        .unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("42501")
    );
    denied.rollback().await.unwrap();
    assert_eq!(terms(&f, f.org, message.id).await, own_after);
    assert_eq!(terms(&f, foreign, message.id).await, foreign_before);
}
