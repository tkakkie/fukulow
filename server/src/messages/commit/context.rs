use super::Transaction;
use crate::{
    database::{
        test_support::{clean, pools, settings},
        tests::interrupted,
    },
    messages::admission::Admission,
};
use sqlx::PgPool;
use uuid::Uuid;

async fn begin(pool: &PgPool, organization: Uuid) -> Transaction {
    let permit = Admission::new(pool.clone(), 1)
        .reserve_send(organization, Uuid::new_v4())
        .unwrap()
        .acquire()
        .await
        .unwrap();
    Transaction::begin(permit, "BEGIN", Some(organization))
        .await
        .unwrap()
}

#[fukulow_test::test]
async fn send_context_is_bound_and_cleared_on_commit_rollback_error_and_abort(pool: PgPool) {
    let pools = pools(pool).await;
    let mut pid = clean(&pools.app).await;
    for outcome in 0..5 {
        let organization = Uuid::new_v4();
        let mut tx = begin(&pools.app, organization).await;
        let query: String = sqlx::query_scalar("SELECT query FROM pg_stat_activity WHERE pid = $1")
            .bind(pid)
            .fetch_one(&pools.admin)
            .await
            .unwrap();
        assert_eq!(
            query,
            "SELECT set_config('fukulow.organization_id', $1, true)"
        );
        assert_eq!(
            settings(tx.connection_mut().unwrap()).await,
            (Some(organization.to_string()), None)
        );
        if outcome >= 3 {
            sqlx::query("SELECT 1 / 0")
                .execute(tx.connection_mut().unwrap())
                .await
                .unwrap_err();
        }
        match outcome {
            0 | 3 => tx.commit().await.unwrap(),
            1 | 4 => tx.rollback().await.unwrap(),
            // The send owner drops its transaction on a body error.
            _ => drop(tx),
        }
        let next = clean(&pools.app).await;
        if outcome == 2 {
            assert_ne!(next, pid);
        } else {
            assert_eq!(next, pid);
        }
        pid = next;
    }
    pools.app.close().await;
}

#[fukulow_test::test]
async fn send_context_cancelled_begin_setting_work_and_cleanup_discard(pool: PgPool) {
    let pools = pools(pool).await;
    for statement in [
        "BEGIN",
        "SELECT set_config('fukulow.organization_id', $1, true)",
        "SELECT 314314",
        "COMMIT",
        "ROLLBACK",
    ] {
        interrupted::at(
            &pools.admin,
            &pools.app,
            statement,
            async |single: &PgPool| {
                let mut tx = begin(single, Uuid::new_v4()).await;
                sqlx::query("SELECT 314314")
                    .execute(tx.connection_mut()?)
                    .await?;
                if statement == "ROLLBACK" {
                    tx.rollback().await
                } else {
                    tx.commit().await
                }
            },
        )
        .await;
    }
    pools.app.close().await;
}

#[fukulow_test::test]
async fn send_context_failed_rollback_discards_connection(pool: PgPool) {
    let pools = pools(pool).await;
    interrupted::failed_rollback(&pools.app, async |single: &PgPool, pid| {
        let tx = begin(single, Uuid::new_v4()).await;
        let crate::database::InternalError::Db(error) = tx.rollback().await.unwrap_err() else {
            panic!("expected the original SQLx error");
        };
        assert_eq!(
            error.as_database_error().unwrap().code().as_deref(),
            Some("22012")
        );
        assert_ne!(
            clean(single).await,
            pid,
            "failed send ROLLBACK must discard a live backend"
        );
    })
    .await;
    pools.app.close().await;
}
