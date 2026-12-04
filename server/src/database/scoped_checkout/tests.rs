use super::ScopedCheckout;
use crate::database::{
    test_support::{clean, context_policies, pools, settings},
    tests::interrupted,
};
use futures_util::TryStreamExt;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

const ROWS: &str = "SELECT pg_backend_pid(), organization_id FROM organizations";

async fn statement(
    checkout: &mut ScopedCheckout,
    org: Uuid,
) -> Result<Vec<(i32, Uuid)>, sqlx::Error> {
    use sqlx::Row;
    checkout
        .statement(org, ROWS, async |connection, query| {
            query
                .try_map(|row| Ok((row.try_get(0)?, row.try_get(1)?)))
                .fetch_all(connection)
                .await
        })
        .await
}

async fn assert_unscoped(checkout: &mut ScopedCheckout) {
    let connection = checkout.checkout.as_deref_mut().unwrap();
    assert_eq!(settings(connection).await, (None, None));
    assert!(
        sqlx::query(ROWS)
            .fetch_all(connection)
            .await
            .unwrap()
            .is_empty()
    );
}

#[fukulow_test::test]
async fn rebinds_context(pool: PgPool) {
    let pools = pools(pool).await;
    context_policies(&pools.admin).await;
    let [first, second] = [Uuid::new_v4(), Uuid::new_v4()];
    sqlx::query(
        "INSERT INTO organizations (organization_id, name) VALUES ($1, 'First'), ($2, 'Second')",
    )
    .bind(first)
    .bind(second)
    .execute(&pools.admin)
    .await
    .unwrap();
    let pid = clean(&pools.app).await;
    let mut checkout = ScopedCheckout::acquire(&pools.app).await.unwrap();
    assert_eq!(
        statement(&mut checkout, first).await.unwrap(),
        [(pid, first)]
    );
    assert_unscoped(&mut checkout).await;

    let error = checkout
        .read_only(second, async |connection: &mut PgConnection| {
            let mode: (String, String) = sqlx::query_as(
                "SELECT current_setting('transaction_read_only'), current_setting('transaction_isolation')",
            )
            .fetch_one(&mut *connection)
            .await?;
            assert_eq!(mode, ("on".into(), "repeatable read".into()));
            let rows: Vec<(i32, Uuid)> = sqlx::query_as(ROWS).fetch_all(&mut *connection).await?;
            assert_eq!(rows, [(pid, second)]);
            sqlx::query("SET LOCAL statement_timeout = '50ms'")
                .execute(&mut *connection)
                .await?;
            sqlx::query("SELECT pg_sleep(60)").execute(connection).await
        })
        .await
        .unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("57014")
    );
    assert_unscoped(&mut checkout).await;
    assert_eq!(
        statement(&mut checkout, first).await.unwrap(),
        [(pid, first)]
    );
    drop(checkout);
    assert_eq!(clean(&pools.app).await, pid);
    pools.app.close().await;
}

async fn assert_poisoned(checkout: &mut ScopedCheckout) {
    let org = Uuid::new_v4();
    let statement = checkout.statement(org, "SELECT 1", async |_, _| {
        unreachable!("discarded checkout must reject the statement")
    });
    assert!(matches!(
        statement.await,
        Err::<(), _>(sqlx::Error::Protocol(_))
    ));
    let snapshot = checkout.read_only(org, async |_: &mut PgConnection| {
        unreachable!("discarded checkout must reject the snapshot")
    });
    assert!(matches!(
        snapshot.await,
        Err::<(), sqlx::Error>(sqlx::Error::Protocol(_))
    ));
}

#[fukulow_test::test]
async fn failed_rollback_detaches(pool: PgPool) {
    let pools = pools(pool).await;
    interrupted::failed_rollback(&pools.app, async |single: &PgPool, pid| {
        let mut checkout = ScopedCheckout::acquire(single).await.unwrap();
        let result: Result<(), sqlx::Error> = checkout
            .read_only(Uuid::new_v4(), async |_: &mut PgConnection| Ok(()))
            .await;
        assert_eq!(
            result
                .unwrap_err()
                .as_database_error()
                .unwrap()
                .code()
                .as_deref(),
            Some("22012")
        );
        assert_eq!(single.size(), 0);
        assert_poisoned(&mut checkout).await;
        assert_ne!(clean(single).await, pid);
    })
    .await;
    pools.app.close().await;
}

#[fukulow_test::test]
async fn scoped_checkout_detaches_when_implicit_completion_fails(pool: PgPool) {
    let pools = pools(pool).await;
    let pid = clean(&pools.app).await;
    let mut checkout = ScopedCheckout::acquire(&pools.app).await.unwrap();
    let result = checkout
        .statement(
            Uuid::new_v4(),
            "SELECT 1 / (2 - n) FROM generate_series(1, 2) n",
            async |connection, query| {
                // The first row succeeds before the remaining result fails.
                assert!(query.fetch(connection).try_next().await?.is_some());
                Ok(())
            },
        )
        .await;
    assert_eq!(
        result
            .unwrap_err()
            .as_database_error()
            .unwrap()
            .code()
            .as_deref(),
        Some("22012")
    );
    assert_eq!(pools.app.size(), 0);
    assert_poisoned(&mut checkout).await;
    assert_ne!(clean(&pools.app).await, pid);

    pools.app.close().await;
}

#[fukulow_test::test]
async fn scoped_checkout_cancelled_operation_detaches_before_reuse(pool: PgPool) {
    let pools = pools(pool).await;
    let org = Uuid::new_v4();
    let pid = clean(&pools.app).await;
    let mut checkout = ScopedCheckout::acquire(&pools.app).await.unwrap();
    let (entered, started) = tokio::sync::oneshot::channel();
    let mut operation = Box::pin(
        checkout.read_only(org, async |connection: &mut PgConnection| {
            assert_eq!(settings(connection).await, (Some(org.to_string()), None));
            entered.send(()).unwrap();
            std::future::pending::<Result<(), sqlx::Error>>().await
        }),
    );
    tokio::select! {
        result = &mut operation => panic!("operation completed before cancellation: {result:?}"),
        entered = started => entered.unwrap(),
    }
    drop(operation);
    assert_eq!(pools.app.size(), 0);
    assert_poisoned(&mut checkout).await;
    assert_ne!(clean(&pools.app).await, pid);

    interrupted::at(
        &pools.admin,
        &pools.app,
        "ROLLBACK",
        async |single: &PgPool| {
            ScopedCheckout::acquire(single)
                .await?
                .read_only(org, async |_: &mut PgConnection| Ok::<(), sqlx::Error>(()))
                .await
        },
    )
    .await;
    pools.app.close().await;
}
