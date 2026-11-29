use super::*;

#[fukulow_test::test]
async fn channel_create_lock_contention_stays_internal(pool: PgPool) {
    let app = router(&pool).await;
    let org = organization(&pool).await;
    let owner = member(&pool, org, Uuid::new_v4(), "owner").await;
    sqlx::raw_sql(
        "CREATE FUNCTION test_channel_timeout() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE SQLSTATE '55P03'; END $$;
         CREATE TRIGGER test_channel_timeout BEFORE INSERT ON channels
         FOR EACH ROW EXECUTE FUNCTION test_channel_timeout()",
    )
    .execute(&pool)
    .await
    .unwrap();
    let response = request(
        &app,
        "POST",
        "/api/v1/channels",
        &owner,
        json!({"name":"New","visibility":"private"}),
    )
    .await;
    expect_error(
        response,
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal error",
    )
    .await;
}
