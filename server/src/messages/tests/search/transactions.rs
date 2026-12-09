use super::*;
use crate::messages::{commit::pause_commit, tests::history::pause_reply_parent};

pub(super) async fn creation_counts(f: &Fixture) -> (i64, i64, i64) {
    sqlx::query_as(
        "SELECT
            (SELECT count(*) FROM messages WHERE organization_id=$1 AND channel_id=$2),
            (SELECT count(*) FROM message_search_terms WHERE organization_id=$1 AND channel_id=$2),
            COALESCE((SELECT seq FROM channel_message_sequences WHERE organization_id=$1 AND channel_id=$2), 0)",
    )
    .bind(f.org)
    .bind(f.public)
    .fetch_one(&f.pools.admin)
    .await
    .unwrap()
}

#[fukulow_test::test]
async fn search_sees_new_message_and_terms_at_the_same_commit(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let key = Uuid::new_v4();
    let commit = pause_commit(key);
    let pending = spawn_send(&f, f.public, input(key, "Ｓｔｒａße"));
    commit.entered().await;
    assert_eq!(creation_counts(&f).await, (0, 0, 0));
    assert!(ids(&page(&f, &f.token, "strasse", None, None).await).is_empty());
    commit.release();
    let response = pending.await.unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    let created = body(response).await;
    assert_eq!(created["body"], "Ｓｔｒａße");
    assert_eq!(
        ids(&page(&f, &f.token, "strasse", None, None).await),
        [id(&created)]
    );

    let same_transaction: (i64, bool) = sqlx::query_as(
        "SELECT count(*), bool_and(t.xmin=m.xmin)
         FROM messages m JOIN message_search_terms t ON t.organization_id=m.organization_id
             AND t.channel_id=m.channel_id AND t.message_id=m.id
         WHERE m.organization_id=$1 AND m.channel_id=$2 AND m.id=$3",
    )
    .bind(f.org)
    .bind(f.public)
    .bind(id(&created))
    .fetch_one(&f.pools.admin)
    .await
    .unwrap();
    assert_eq!(same_transaction, (11, true));
}

#[fukulow_test::test]
async fn search_term_insert_failure_rolls_back_the_message_and_sequence(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let key = Uuid::new_v4();
    let value = input(key, "needle");
    sqlx::query(
        "ALTER TABLE message_search_terms ADD CONSTRAINT reject_test_needle CHECK (term <> 'nee')",
    )
    .execute(&f.pools.admin)
    .await
    .unwrap();
    assert_error(
        send(&f.app, &f.token, f.public, value.clone()).await,
        StatusCode::INTERNAL_SERVER_ERROR,
    )
    .await;
    assert_eq!(creation_counts(&f).await, (0, 0, 0));
    assert!(ids(&page(&f, &f.token, "needle", None, None).await).is_empty());

    sqlx::query("ALTER TABLE message_search_terms DROP CONSTRAINT reject_test_needle")
        .execute(&f.pools.admin)
        .await
        .unwrap();
    let canonical = sent(&f.app, &f.token, f.public, value.clone()).await;
    assert_eq!(canonical["created_seq"], 1);
    assert_eq!(sent(&f.app, &f.token, f.public, value).await, canonical);
    assert_eq!(creation_counts(&f).await, (1, 9, 1));
}

#[fukulow_test::test]
async fn search_same_key_races_index_only_the_committed_body(pool: PgPool) {
    let f = Fixture::new(crate::test_support::with_connection_budget(&pool, 10)).await;
    // Another instance's send limiter cannot coalesce requests in this instance.
    let winner_app = crate::app(
        AppState::with_test_pool(f.pools.app.clone()),
        Default::default(),
    );
    for (winner_text, loser_text, expected, seq) in [
        ("alpha", "alpha", StatusCode::CREATED, 1),
        ("bravo", "otherbody", StatusCode::CONFLICT, 2),
    ] {
        let key = Uuid::new_v4();
        let gate = pause_reply_parent(key);
        let loser = spawn_send(&f, f.public, input(key, loser_text));
        // Both instances passed the duplicate recheck by the time the winner commits.
        gate.entered().await;
        let value = input(key, winner_text);
        let winner = sent(&winner_app, &f.token, f.public, value.clone()).await;
        gate.release();
        let loser = loser.await.unwrap();
        assert_eq!(loser.status(), expected);
        if expected == StatusCode::CREATED {
            assert_eq!(body(loser).await, winner);
        }
        assert_eq!(sent(&f.app, &f.token, f.public, value).await, winner);
        assert_eq!(winner["created_seq"], seq);
        assert_eq!(creation_counts(&f).await, (seq, seq * 7, seq));
        assert_eq!(
            ids(&page(&f, &f.token, winner_text, None, None).await),
            [id(&winner)]
        );
        assert!(ids(&page(&f, &f.token, "otherbody", None, None).await).is_empty());
    }
}
