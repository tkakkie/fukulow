use super::*;
use crate::{
    auth::member_queries,
    channels::ChannelLock,
    database::{self, InternalError},
    messages::search::extractor::{Terms, normalize},
};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};

pub(super) async fn role_options(admin: &PgPool) -> PgConnectOptions {
    sqlx::raw_sql(
        "DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='fukulow_app') THEN
                BEGIN
                    CREATE ROLE fukulow_app NOLOGIN NOINHERIT NOBYPASSRLS NOSUPERUSER;
                EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
                END;
            END IF;
        END $$;",
    )
    .execute(admin)
    .await
    .unwrap();
    database::grants(admin).await.unwrap();
    admin
        .connect_options()
        .as_ref()
        .clone()
        .options([("role", "fukulow_app")])
}

#[fukulow_test::test]
async fn group_statements_use_rls_and_clear_context_on_backend_reuse(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let foreign = organization(&f.admin).await;
    member(&f.admin, foreign, f.sender).await;
    member(&f.admin, foreign, f.peer).await;
    channel(&f.admin, foreign, f.scope.1, f.sender, false).await;
    f.grant(f.peer, 0).await;
    let body = "search";
    let terms = Terms::new(normalize(body, || false).unwrap(), || false).unwrap();
    let id = Uuid::new_v4();
    let key = Uuid::new_v4();
    let targets = [f.peer];
    let fresh = |id| {
        [super::super::storage::Fresh {
            id,
            seq: 1,
            sender: f.sender,
            client: key,
            body,
            terms: &terms,
            targets: &targets,
        }]
    };
    let keys = [(f.sender, key, None)];
    let candidates = [((f.sender, 0), targets.as_slice())];
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect_with(role_options(&f.admin).await)
        .await
        .unwrap();
    let role: (String, bool, i32) = sqlx::query_as(
        "SELECT current_user::text, row_security_active('messages'), pg_backend_pid()",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!((&*role.0, role.1), ("fukulow_app", true));
    let scoped = fresh(id);

    for (org, commit) in [(f.scope.0, true), (foreign, false)] {
        let scope = (org, f.scope.1);
        let mut tx = pool.begin().await.unwrap();
        assert_eq!(
            database::test_support::settings(&mut tx).await,
            (None, None)
        );
        database::set_organization(&mut tx, org).await.unwrap();
        let tickets = ChannelLock::lock_send_set(&mut tx, org, scope.1, &candidates)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(tickets[0].sender_visible, Some(true));
        assert_eq!(tickets[0].accepted_targets, vec![f.peer]);
        let probe = super::super::storage::probe(&mut tx, org, &keys)
            .await
            .unwrap();
        let [(generation, false)] = probe.as_slice() else {
            panic!("{probe:?}")
        };
        assert_eq!(
            super::super::storage::allocate(&mut tx, scope, 1)
                .await
                .unwrap(),
            1
        );
        let mut messages =
            super::super::storage::insert_messages(&mut tx, scope, *generation, &scoped)
                .await
                .unwrap();
        super::super::storage::insert_search(&mut tx, scope, &scoped)
            .await
            .unwrap();
        super::super::storage::insert_mentions(&mut tx, scope, &scoped)
            .await
            .unwrap();
        super::super::storage::mention_names(&mut tx, org, &scoped, &mut messages)
            .await
            .unwrap();
        assert_eq!(messages[0].mentions.as_ref().unwrap()[0].member_id, f.peer);
        if commit {
            tx.commit().await.unwrap();
        } else {
            tx.rollback().await.unwrap();
        }
        assert_eq!(database::test_support::clean(&pool).await, role.2);
    }

    for context in [None, Some(foreign)] {
        let mut tx = pool.begin().await.unwrap();
        if let Some(context) = context {
            database::set_organization(&mut tx, context).await.unwrap();
        }
        let tickets = ChannelLock::lock_send_set(&mut tx, f.scope.0, f.scope.1, &candidates)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(tickets[0].sender_visible, None);
        assert!(
            member_queries::lock_send_members(&mut tx, f.scope.0, &[f.sender, f.peer])
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            member_queries::display_identities(&mut tx, f.scope.0, &[f.peer])
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            super::super::storage::probe(&mut tx, f.scope.0, &keys)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(matches!(
            super::super::storage::insert_search(&mut tx, f.scope, &scoped).await,
            Err(InternalError::Invariant)
        ));

        for statement in 0..3 {
            let mut savepoint = sqlx::Acquire::begin(&mut tx).await.unwrap();
            let error = match statement {
                0 => super::super::storage::allocate(&mut savepoint, f.scope, 1)
                    .await
                    .unwrap_err(),
                1 => super::super::storage::insert_messages(
                    &mut savepoint,
                    f.scope,
                    Uuid::new_v4(),
                    &fresh(Uuid::new_v4()),
                )
                .await
                .unwrap_err(),
                _ => match super::super::storage::insert_mentions(&mut savepoint, f.scope, &scoped)
                    .await
                    .unwrap_err()
                {
                    InternalError::Db(error) => error,
                    error => panic!("{error:?}"),
                },
            };
            assert_eq!(
                error.as_database_error().unwrap().code().as_deref(),
                Some("42501")
            );
            savepoint.rollback().await.unwrap();
        }
        tx.rollback().await.unwrap();
    }
    let counts = f.counts().await;
    assert_eq!((counts.0, counts.1, counts.3, counts.4), (1, 1, 1, 1));
    pool.close().await;
}
