use super::*;
use crate::database::test_support::clean;
use sqlx::postgres::PgPoolOptions;

const ATTEMPT_BASELINE_TRIGGER: &str =
    "CREATE TEMP TABLE attempt (organization_id uuid NOT NULL, channel_id uuid NOT NULL, member_id uuid NOT NULL) ON COMMIT DROP;
     CREATE FUNCTION pg_temp.attempt_baseline() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
         PERFORM public.insert_unread_baselines(NEW.organization_id, NEW.channel_id, NEW.member_id, 0);
         RETURN NEW;
     END $$;
     CREATE TRIGGER attempt AFTER INSERT ON attempt FOR EACH ROW EXECUTE FUNCTION pg_temp.attempt_baseline();";

#[fukulow_test::test]
async fn scoped_trigger_alone_bypasses_derivation(pool: PgPool) {
    let (app, org, owner_id, channel, owner) = fixture(&pool).await;
    let viewer = Uuid::new_v4();
    member(&pool, org, viewer).await;
    roles::role(&pool, org, viewer, "guest").await;
    let implicit = Uuid::new_v4();
    member(&pool, org, implicit).await;
    post(&app, &owner, channel, None).await;
    post(&app, &owner, channel, Some("Indexed")).await;
    roles::grant(&pool, org, channel, owner_id).await;
    set_visibility(&mut pool.acquire().await.unwrap(), org, channel, "private").await;

    let runtime = crate::test_app_pool(pool.clone()).await;
    let mut direct = scope(&runtime, org).await;
    let forbidden = sqlx::query("SELECT public.insert_unread_baselines($1,$2,$3,0)")
        .bind(org)
        .bind(channel)
        .bind(viewer)
        .execute(&mut *direct)
        .await
        .unwrap_err();
    assert_eq!(
        forbidden.as_database_error().unwrap().code().unwrap(),
        "42501"
    );
    direct.rollback().await.unwrap();

    // Prove that the scoped runtime grant skips the old derivation. SET ROLE
    // reproduces the runtime privileges in the same transaction as the stub.
    let mut tx = scope(&pool, org).await;
    sqlx::raw_sql(
        "CREATE OR REPLACE FUNCTION public.unread_position_ordinals() RETURNS trigger
         LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'general derivation ran'; END $$;",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(&format!(
        "SET LOCAL ROLE {}",
        runtime.connect_options().get_username()
    ))
    .execute(&mut *tx)
    .await
    .unwrap();
    grant(&mut tx, org, channel, viewer).await;
    set_visibility(&mut tx, org, channel, "public").await;
    for member in [viewer, implicit] {
        let read: (i64, i64, i64) =
            sqlx::query_as("SELECT read_seq, read_ordinal, read_own_ordinal FROM topic_read_positions WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3")
                .bind(org).bind(channel).bind(member).fetch_one(&mut *tx).await.unwrap();
        assert_eq!(read, (2, 1, 0));
    }
    tx.rollback().await.unwrap();

    // A role's own trigger and a selected Organization cannot grant it DML.
    let mut unprivileged = scope(&pool, org).await;
    // Grant EXECUTE within this transaction to exercise the function's INSERT checks.
    sqlx::raw_sql(&format!(
        "{ATTEMPT_BASELINE_TRIGGER}
         GRANT INSERT ON attempt TO pg_read_all_data;
         GRANT EXECUTE ON FUNCTION public.insert_unread_baselines(uuid, uuid, uuid, bigint) TO pg_read_all_data;
         SET LOCAL ROLE pg_read_all_data;",
    ))
    .execute(&mut *unprivileged).await.unwrap();
    let forbidden = sqlx::query("INSERT INTO attempt VALUES ($1,$2,$3)")
        .bind(org)
        .bind(channel)
        .bind(viewer)
        .execute(&mut *unprivileged)
        .await
        .unwrap_err();
    assert_eq!(
        forbidden.as_database_error().unwrap().message(),
        "Unread initialization requires a scoped access trigger"
    );
    unprivileged.rollback().await.unwrap();

    // A direct SQL caller cannot opt in through ordinals, the sequence value,
    // advisory locks, or a user-defined session parameter.
    let mut direct = scope(&runtime, org).await;
    sqlx::query("SELECT set_config('fukulow.unread_baseline', 'on', true), pg_advisory_xact_lock_shared(hashtextextended($1::uuid::text || '/' || $2::uuid::text, 135))")
        .bind(org).bind(channel).execute(&mut *direct).await.unwrap();
    sqlx::query("DELETE FROM channel_read_positions WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3")
        .bind(org).bind(channel).bind(owner_id).execute(&mut *direct).await.unwrap();
    let ordinals: (i64, i64) = sqlx::query_as(
        "INSERT INTO channel_read_positions VALUES ($1,$2,$3,0,2,2,99,98)
         RETURNING read_ordinal, read_own_ordinal",
    )
    .bind(org)
    .bind(channel)
    .bind(owner_id)
    .fetch_one(&mut *direct)
    .await
    .unwrap();
    assert_eq!(ordinals, (1, 1));
    let ordinals: (i64, i64) = sqlx::query_as(
        "INSERT INTO topic_read_positions
         SELECT organization_id, channel_id, $3, id, 2, 99, 98 FROM topics WHERE organization_id=$1 AND channel_id=$2
         RETURNING read_ordinal, read_own_ordinal",
    )
    .bind(org).bind(channel).bind(owner_id).fetch_one(&mut *direct).await.unwrap();
    assert_eq!(ordinals, (1, 1));
    let ordinals: (i64, i64) = sqlx::query_as(
        "UPDATE topic_read_positions SET read_seq=1, read_ordinal=99, read_own_ordinal=98
         WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3
         RETURNING read_ordinal, read_own_ordinal",
    )
    .bind(org)
    .bind(channel)
    .bind(owner_id)
    .fetch_one(&mut *direct)
    .await
    .unwrap();
    assert_eq!(ordinals, (0, 0));
    sqlx::query("DELETE FROM topic_read_positions WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3")
        .bind(org).bind(channel).bind(owner_id).execute(&mut *direct).await.unwrap();
    let ordinals: (i64, i64) = sqlx::query_as(
        "INSERT INTO topic_read_positions (organization_id, channel_id, member_id, topic_id, read_seq)
         SELECT organization_id, channel_id, $3, id, 2 FROM topics WHERE organization_id=$1 AND channel_id=$2
         RETURNING read_ordinal, read_own_ordinal",
    )
    .bind(org).bind(channel).bind(owner_id).fetch_one(&mut *direct).await.unwrap();
    assert_eq!(ordinals, (1, 1));
    direct.rollback().await.unwrap();
}

#[fukulow_test::test]
async fn baseline_definer_denies_foreign_organization_context(pool: PgPool) {
    let (app, org_a, owner_id, channel, owner) = fixture(&pool).await;
    let org_b = organization(&pool).await;
    let message = post(&app, &owner, channel, Some("Topic")).await;
    sqlx::query("DELETE FROM channel_read_positions WHERE (organization_id, channel_id, member_id) = ($1, $2, $3)")
        .bind(org_a).bind(channel).bind(owner_id).execute(&pool).await.unwrap();
    assert!(positions(&pool, org_a, channel, owner_id).await.is_empty());

    let runtime = crate::test_app_pool(pool.clone()).await;
    let runtime_role = runtime.connect_options().get_username().to_owned();
    for context in [org_b, org_a] {
        let mut tx = scope(&pool, context).await;
        // The temp table has no RLS. The runtime caller enters the definer through
        // its trigger with the same eligible row in both Organization contexts.
        sqlx::raw_sql(&format!(
            "{ATTEMPT_BASELINE_TRIGGER}
             GRANT INSERT ON attempt TO {runtime_role};
             SET LOCAL ROLE {runtime_role};"
        ))
        .execute(&mut *tx)
        .await
        .unwrap();
        let result = sqlx::query("INSERT INTO attempt VALUES ($1,$2,$3)")
            .bind(org_a)
            .bind(channel)
            .bind(owner_id)
            .execute(&mut *tx)
            .await;
        if context == org_b {
            let denied = result.expect_err("foreign Organization context initialized positions");
            let error = denied.as_database_error().unwrap();
            assert_eq!(error.code().as_deref(), Some("42501"));
            assert_eq!(
                error.message(),
                "Unread initialization requires a scoped access trigger"
            );
            tx.rollback().await.unwrap();
            assert!(positions(&pool, org_a, channel, owner_id).await.is_empty());
        } else {
            assert_eq!(result.unwrap().rows_affected(), 1);
            tx.commit().await.unwrap();
        }
    }
    let rows = positions(&pool, org_a, channel, owner_id).await;
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().any(|row| row["initial_seq"] == 1));
    assert!(
        rows.iter()
            .any(|row| row["topic_id"] == message["topic_id"])
    );
    assert!(rows.iter().all(|row| row["read_seq"] == 1));
}

#[fukulow_test::test]
async fn lagging_counter_uses_derivation(pool: PgPool) {
    let (app, org, _, channel, owner) = fixture(&pool).await;
    let viewer = Uuid::new_v4();
    member(&pool, org, viewer).await;
    roles::role(&pool, org, viewer, "guest").await;
    post(&app, &owner, channel, Some("Topic")).await;
    post(&app, &owner, channel, Some("Topic")).await;
    sqlx::query(
        "UPDATE channel_message_sequences SET seq=1 WHERE organization_id=$1 AND channel_id=$2",
    )
    .bind(org)
    .bind(channel)
    .execute(&pool)
    .await
    .unwrap();

    let runtime = crate::test_app_pool(pool.clone()).await;
    let mut tx = scope(&runtime, org).await;
    grant(&mut tx, org, channel, viewer).await;
    tx.commit().await.unwrap();
    let rows = positions(&pool, org, channel, viewer).await;
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|row| row["read_seq"] == 1));
    assert!(
        rows.iter()
            .any(|row| row["topic_id"].is_string() && row["read_ordinal"] == 1)
    );
}

#[fukulow_test::test]
async fn rls_scopes_reused_connection(pool: PgPool) {
    let (app, org_a, owner, channel, token_a) = fixture(&pool).await;
    let org_b = organization(&pool).await;
    let token_b = member(&pool, org_b, owner).await;
    super::channel(&pool, org_b, channel, owner, false).await;
    let guest = Uuid::new_v4();
    for org in [org_a, org_b] {
        member(&pool, org, guest).await;
        roles::role(&pool, org, guest, "guest").await;
    }
    post(&app, &token_a, channel, Some("Topic")).await;
    post(&app, &token_b, channel, Some("Topic")).await;
    post(&app, &token_b, channel, Some("Topic")).await;

    let runtime = crate::test_app_pool(pool.clone()).await;
    let single = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(runtime.connect_options().as_ref().clone())
        .await
        .unwrap();
    let pid = clean(&single).await;
    for (org, foreign, read_seq) in [(org_a, org_b, 1), (org_b, org_a, 2)] {
        let mut wrong = scope(&single, org).await;
        let denied = sqlx::query(
            "INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)",
        )
        .bind(foreign)
        .bind(channel)
        .bind(guest)
        .execute(&mut *wrong)
        .await
        .unwrap_err();
        assert_eq!(denied.as_database_error().unwrap().code().unwrap(), "42501");
        wrong.rollback().await.unwrap();

        let mut no_context = single.begin().await.unwrap();
        let denied = sqlx::query(
            "INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)",
        )
        .bind(org)
        .bind(channel)
        .bind(guest)
        .execute(&mut *no_context)
        .await
        .unwrap_err();
        assert_eq!(denied.as_database_error().unwrap().code().unwrap(), "42501");
        no_context.rollback().await.unwrap();
        assert!(positions(&pool, org, channel, guest).await.is_empty());

        let mut scoped = scope(&single, org).await;
        grant(&mut scoped, org, channel, guest).await;
        scoped.commit().await.unwrap();
        let rows = positions(&pool, org, channel, guest).await;
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|row| row["read_seq"] == read_seq));
        assert_eq!(clean(&single).await, pid);
        let visible: i64 = sqlx::query_scalar("SELECT count(*) FROM topic_read_positions")
            .fetch_one(&single)
            .await
            .unwrap();
        assert_eq!(visible, 0);
        recount(&pool, org).await;
    }
    single.close().await;
}
