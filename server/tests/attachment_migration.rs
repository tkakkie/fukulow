#![cfg(test)]

use sqlx::{PgConnection, PgPool, migrate::Migrator};

const STORAGE_MIGRATION: i64 = 202612110001;

fn migrations_before_attachment_storage() -> Migrator {
    let mut previous = sqlx::migrate!();
    previous
        .migrations
        .to_mut()
        .retain(|migration| migration.version < STORAGE_MIGRATION);
    previous
}

#[sqlx::test(migrations = false)]
async fn attachment_migration_defaults_existing_messages_without_rewriting_them(pool: PgPool) {
    migrations_before_attachment_storage()
        .run(&pool)
        .await
        .unwrap();
    let mut tx = pool.begin().await.unwrap();
    sqlx::raw_sql(
        "INSERT INTO organizations (organization_id, name)
             VALUES ('10000000-0000-0000-0000-000000000001', 'Organization');
         INSERT INTO accounts (id, email, password_hash)
             VALUES ('10000000-0000-0000-0000-000000000002', 'member@example.com', 'unused');
         INSERT INTO users (organization_id, id, account_id, name, role)
             VALUES ('10000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000002',
                     '10000000-0000-0000-0000-000000000002', 'Member', 'owner');
         INSERT INTO channels (organization_id, id, name, visibility)
             VALUES ('10000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000003',
                     'general', 'public');
         INSERT INTO messages (organization_id, id, channel_id, seq, sender, client_message_id, body)
             VALUES ('10000000-0000-0000-0000-000000000001', gen_random_uuid(),
                     '10000000-0000-0000-0000-000000000003', 1,
                     '10000000-0000-0000-0000-000000000002', gen_random_uuid(), 'old message');",
    )
    .execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    const TUPLE: &str = "SELECT pg_relation_filenode('public.messages')::text, ctid::text, xmin::text FROM messages";
    let before: (String, String, String) = sqlx::query_as(TUPLE).fetch_one(&pool).await.unwrap();
    sqlx::migrate!().run(&pool).await.unwrap();
    let after: (String, String, String) = sqlx::query_as(TUPLE).fetch_one(&pool).await.unwrap();
    assert_eq!(before, after);
    let row: (String, bool) = sqlx::query_as("SELECT body, has_attachments FROM messages")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(row, ("old message".into(), false));
    let missing: bool = sqlx::query_scalar(
        "SELECT atthasmissing FROM pg_attribute
           WHERE attrelid = 'public.messages'::regclass AND attname = 'has_attachments'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(missing);
}

async fn ensure_app_role(conn: &mut PgConnection) {
    sqlx::raw_sql(
        "DO $$ BEGIN
            IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'fukulow_app') THEN
                BEGIN CREATE ROLE fukulow_app NOINHERIT;
                EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
                END;
            END IF;
         END $$;",
    )
    .execute(conn)
    .await
    .unwrap();
}

#[sqlx::test(migrations = false)]
async fn attachment_migration_revokes_default_ledger_grants_before_reapply(pool: PgPool) {
    migrations_before_attachment_storage()
        .run(&pool)
        .await
        .unwrap();
    let mut tx = pool.begin().await.unwrap();
    ensure_app_role(&mut tx).await;
    sqlx::raw_sql(include_str!("../../deploy/db-grants.sql"))
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::raw_sql(include_str!(
        "../migrations/202612110001_attachment_storage.sql"
    ))
    .execute(&mut *tx)
    .await
    .unwrap();
    for privilege in ["SELECT", "INSERT", "UPDATE", "DELETE"] {
        let (attachments, ledger): (bool, bool) = sqlx::query_as(
            "SELECT has_table_privilege('fukulow_app', 'public.attachments', $1),
                    has_table_privilege('fukulow_app', 'public.attachment_usage', $1)",
        )
        .bind(privilege)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert!(attachments, "expected the default {privilege} grant");
        assert!(!ledger, "the ledger retained the default {privilege} grant");
    }
    tx.rollback().await.unwrap();
}

#[sqlx::test]
async fn attachment_usage_grants_keep_counter_identity_and_resync_owner_managed(pool: PgPool) {
    let mut tx = pool.begin().await.unwrap();
    ensure_app_role(&mut tx).await;
    for _ in 0..2 {
        sqlx::raw_sql(include_str!("../../deploy/db-grants.sql"))
            .execute(&mut *tx)
            .await
            .unwrap();
    }
    sqlx::query("SET LOCAL ROLE fukulow_app")
        .execute(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM public.attachment_usage")
            .fetch_one(&mut *tx)
            .await
            .unwrap(),
        3
    );
    sqlx::query(
        "SELECT spent FROM public.attachment_usage WHERE counter = 'storage' FOR NO KEY UPDATE",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query("UPDATE public.attachment_usage SET spent = 1 WHERE counter = 'storage'")
        .execute(&mut *tx)
        .await
        .unwrap();
    for sql in [
        "UPDATE public.attachment_usage SET counter = counter",
        "UPDATE public.attachment_usage SET resync_required = false",
        "DELETE FROM public.attachment_usage",
        "INSERT INTO public.attachment_usage (counter) VALUES ('storage') ON CONFLICT DO NOTHING",
    ] {
        use sqlx::Acquire;
        let mut savepoint = tx.begin().await.unwrap();
        let denied = sqlx::query(sql).execute(&mut *savepoint).await.unwrap_err();
        assert_eq!(
            denied.as_database_error().unwrap().code().as_deref(),
            Some("42501"),
            "{sql}"
        );
        savepoint.rollback().await.unwrap();
    }
    tx.rollback().await.unwrap();
}
