use super::{transactions::creation_counts, *};
use crate::test_support::{FAIL_CURSOR_NONCE, http::assert_internal_error};

#[fukulow_test::test]
async fn search_cursor_nonce_failure_returns_internal_error(pool: PgPool) {
    let f = Fixture::new(pool).await;
    bulk(&f, f.public, 1..=21, "needle", "1 minute", false).await;
    let before = creation_counts(&f).await;
    let response = FAIL_CURSOR_NONCE
        .scope((), get(&f.app, f.org, &f.token, Some("needle"), None, None))
        .await;
    assert_internal_error(response).await;

    let mut tx = f.pools.admin.begin().await.unwrap();
    sqlx::query("LOCK TABLE messages, message_search_terms IN ACCESS EXCLUSIVE MODE NOWAIT")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(creation_counts(&f).await, before);
    let recovered = page(&f, &f.token, "needle", None, None).await;
    assert_eq!(ids(&recovered).len(), 20);
    assert!(recovered["next_cursor"].is_string());
}
