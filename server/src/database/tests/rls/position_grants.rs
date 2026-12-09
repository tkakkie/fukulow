use super::{database, pools, sqlstate, tenant_base};
use sqlx::{PgConnection, PgPool};

const CHANNEL: &str = "channel_read_positions";
const TOPIC: &str = "topic_read_positions";

async fn assert_denied(pool: PgPool, table: &str, statement: &str) {
    let pools = pools(pool).await;
    let tenant = tenant_base(&pools.admin).await;
    let error = database::organization(
        &pools.app,
        tenant.organization,
        async |tx: &mut PgConnection| {
            let rows: i64 = sqlx::query_scalar(&format!("SELECT count(*) FROM {table}"))
                .fetch_one(&mut *tx)
                .await?;
            assert_eq!(rows, 1);
            sqlx::query(statement).execute(tx).await
        },
    )
    .await
    .unwrap_err();
    assert_eq!(
        sqlstate(&error).as_deref(),
        Some("42501"),
        "{statement}: {error}"
    );
}

async fn assert_update_denied(pool: PgPool, table: &str, column: &str) {
    assert_denied(
        pool,
        table,
        &format!("UPDATE {table} SET {column} = {column}"),
    )
    .await;
}

#[fukulow_test::test]
async fn channel_organization_id_update_denied(pool: PgPool) {
    assert_update_denied(pool, CHANNEL, "organization_id").await;
}

#[fukulow_test::test]
async fn channel_channel_id_update_denied(pool: PgPool) {
    assert_update_denied(pool, CHANNEL, "channel_id").await;
}

#[fukulow_test::test]
async fn channel_member_id_update_denied(pool: PgPool) {
    assert_update_denied(pool, CHANNEL, "member_id").await;
}

#[fukulow_test::test]
async fn channel_membership_revision_update_denied(pool: PgPool) {
    assert_update_denied(pool, CHANNEL, "membership_revision").await;
}

#[fukulow_test::test]
async fn channel_initial_seq_update_denied(pool: PgPool) {
    assert_update_denied(pool, CHANNEL, "initial_seq").await;
}

#[fukulow_test::test]
async fn channel_read_ordinal_update_denied(pool: PgPool) {
    assert_update_denied(pool, CHANNEL, "read_ordinal").await;
}

#[fukulow_test::test]
async fn channel_read_own_ordinal_update_denied(pool: PgPool) {
    assert_update_denied(pool, CHANNEL, "read_own_ordinal").await;
}

#[fukulow_test::test]
async fn channel_snapshot_has_own_update_denied(pool: PgPool) {
    assert_update_denied(pool, CHANNEL, "snapshot_has_own").await;
}

#[fukulow_test::test]
async fn topic_organization_id_update_denied(pool: PgPool) {
    assert_update_denied(pool, TOPIC, "organization_id").await;
}

#[fukulow_test::test]
async fn topic_channel_id_update_denied(pool: PgPool) {
    assert_update_denied(pool, TOPIC, "channel_id").await;
}

#[fukulow_test::test]
async fn topic_member_id_update_denied(pool: PgPool) {
    assert_update_denied(pool, TOPIC, "member_id").await;
}

#[fukulow_test::test]
async fn topic_topic_id_update_denied(pool: PgPool) {
    assert_update_denied(pool, TOPIC, "topic_id").await;
}

#[fukulow_test::test]
async fn topic_read_ordinal_update_denied(pool: PgPool) {
    assert_update_denied(pool, TOPIC, "read_ordinal").await;
}

#[fukulow_test::test]
async fn topic_read_own_ordinal_update_denied(pool: PgPool) {
    assert_update_denied(pool, TOPIC, "read_own_ordinal").await;
}

#[fukulow_test::test]
async fn channel_delete_denied(pool: PgPool) {
    assert_denied(pool, CHANNEL, "DELETE FROM channel_read_positions").await;
}

#[fukulow_test::test]
async fn topic_delete_denied(pool: PgPool) {
    assert_denied(pool, TOPIC, "DELETE FROM topic_read_positions").await;
}

#[fukulow_test::test]
async fn channel_insert_denied(pool: PgPool) {
    assert_denied(
        pool,
        CHANNEL,
        "INSERT INTO channel_read_positions
        (organization_id, channel_id, member_id, membership_revision, initial_seq, read_seq)
        SELECT organization_id, channel_id, member_id, membership_revision, initial_seq, read_seq
        FROM channel_read_positions ON CONFLICT DO NOTHING",
    )
    .await;
}

#[fukulow_test::test]
async fn topic_read_ordinal_insert_denied(pool: PgPool) {
    assert_denied(
        pool,
        TOPIC,
        "INSERT INTO topic_read_positions
        (organization_id, channel_id, member_id, topic_id, read_seq, read_ordinal)
        SELECT organization_id, channel_id, member_id, topic_id, read_seq, read_ordinal
        FROM topic_read_positions ON CONFLICT DO NOTHING",
    )
    .await;
}

#[fukulow_test::test]
async fn topic_read_own_ordinal_insert_denied(pool: PgPool) {
    assert_denied(
        pool,
        TOPIC,
        "INSERT INTO topic_read_positions
        (organization_id, channel_id, member_id, topic_id, read_seq, read_own_ordinal)
        SELECT organization_id, channel_id, member_id, topic_id, read_seq, read_own_ordinal
        FROM topic_read_positions ON CONFLICT DO NOTHING",
    )
    .await;
}

#[fukulow_test::test]
async fn initialize_unread_execute_denied(pool: PgPool) {
    assert_denied(
        pool,
        CHANNEL,
        "SELECT public.initialize_unread(
        organization_id, channel_id, member_id, membership_revision)
        FROM channel_read_positions",
    )
    .await;
}

async fn assert_position_grants(conn: &mut PgConnection, table: &str, insert: &[&str]) {
    let (select, delete): (bool, bool) = sqlx::query_as(
        "SELECT has_table_privilege('fukulow_app', $1, 'SELECT'),
                has_table_privilege('fukulow_app', $1, 'DELETE')",
    )
    .bind(table)
    .fetch_one(&mut *conn)
    .await
    .unwrap();
    assert!(select, "{table}: SELECT");
    assert!(!delete, "{table}: DELETE");

    for (privilege, expected) in [("INSERT", insert), ("UPDATE", &["read_seq"][..])] {
        let columns: Vec<String> = sqlx::query_scalar(
            "SELECT attname::text FROM pg_attribute WHERE attrelid = $1::regclass
             AND attnum > 0 AND NOT attisdropped
             AND has_column_privilege('fukulow_app', attrelid, attnum, $2) ORDER BY attname",
        )
        .bind(table)
        .bind(privilege)
        .fetch_all(&mut *conn)
        .await
        .unwrap();
        assert_eq!(columns, expected, "{table}: {privilege}");
    }
}

#[sqlx::test(migrations = false)]
async fn position_grants_survive_upgrade_and_reapply(pool: PgPool) {
    let mut previous = sqlx::migrate!();
    previous
        .migrations
        .to_mut()
        .retain(|m| m.version < 202612090005);
    previous.run(&pool).await.unwrap();
    assert!(database::validate_migrations(&pool).await.is_err());

    // Leave any existing role alone and roll back test-only role creation.
    let mut tx = pool.begin().await.unwrap();
    sqlx::raw_sql(
        "DO $$ BEGIN
            IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'fukulow_app') THEN
                BEGIN
                    CREATE ROLE fukulow_app NOINHERIT;
                EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
                END;
            END IF;
         END $$;",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    let grants = include_str!("../../../../../deploy/db-grants.sql");
    sqlx::raw_sql(grants).execute(&mut *tx).await.unwrap();

    let delete: bool = sqlx::query_scalar(
        "SELECT has_table_privilege('fukulow_app', 'channel_read_positions', 'DELETE')",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert!(delete);

    sqlx::migrate!().run(&mut *tx).await.unwrap();
    for reapply in [false, true] {
        if reapply {
            sqlx::raw_sql(grants).execute(&mut *tx).await.unwrap();
        }
        assert_position_grants(&mut tx, CHANNEL, &[]).await;
        assert_position_grants(
            &mut tx,
            TOPIC,
            &[
                "channel_id",
                "member_id",
                "organization_id",
                "read_seq",
                "topic_id",
            ],
        )
        .await;
    }
    tx.rollback().await.unwrap();
}
