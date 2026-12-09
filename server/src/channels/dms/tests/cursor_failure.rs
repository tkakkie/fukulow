use super::*;
use crate::test_support::{FAIL_CURSOR_NONCE, http::assert_internal_error};

#[fukulow_test::test]
async fn dm_cursor_nonce_failure_returns_internal_error(pool: PgPool) {
    let f = Fixture::new(pool, "member").await;
    let channel = f.dm().await;
    let before = f.snapshot().await;
    let path = "/api/v1/dms/changes?lane=coverage";
    let response = FAIL_CURSOR_NONCE
        .scope((), request(&f.app, "GET", path, &f.at, Value::Null))
        .await;
    assert_internal_error(response).await;

    let mut tx = f.pools.admin.begin().await.unwrap();
    sqlx::query("LOCK TABLE dm_discovery, dm_discovery_counters IN ACCESS EXCLUSIVE MODE NOWAIT")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(f.snapshot().await, before);
    let recovered = f.get(&f.at, path).await;
    assert_eq!(recovered["dms"][0]["id"], channel.to_string());
    assert!(recovered["next_cursor"].is_string());
}
