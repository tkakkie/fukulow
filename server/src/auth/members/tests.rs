use crate::test_support::TestPools;
use sqlx::PgPool;
use uuid::Uuid;

mod last_owner;
mod reauthorization;
mod role_change;

#[fukulow_test::test]
async fn receipt_maintenance_enumerator_is_bounded_ids_only_and_restricted(pool: PgPool) {
    let pools = TestPools::new(pool).await;
    let list = async |after| {
        super::organizations::receipt_discovery_organizations(&pools.app, after)
            .await
            .unwrap()
    };
    assert!(list(None).await.is_empty());
    let ids: Vec<_> = (1..=35).map(Uuid::from_u128).collect();
    sqlx::query(
        "INSERT INTO organizations (organization_id, name)
         SELECT id, 'Organization' FROM unnest($1::uuid[]) AS org(id)",
    )
    .bind(&ids)
    .execute(&pools.admin)
    .await
    .unwrap();
    assert_eq!(list(None).await, ids[..32]);
    assert_eq!(list(Some(ids[31])).await, [&ids[32..], &ids[..29]].concat());
    assert_eq!(list(Some(ids[34])).await, ids[..32]);
    sqlx::query("DELETE FROM organizations WHERE organization_id > $1")
        .bind(ids[1])
        .execute(&pools.admin)
        .await
        .unwrap();
    assert_eq!(list(Some(ids[0])).await, [ids[1], ids[0]]);
    assert_eq!(list(Some(ids[31])).await, ids[..2]);

    let (definer, ids_only, settings, grantees): (bool, bool, Vec<String>, Vec<String>) =
        sqlx::query_as(
            "SELECT p.prosecdef, p.prorettype = 'uuid[]'::regtype, p.proconfig,
                    ARRAY(SELECT COALESCE(r.rolname::text, 'PUBLIC')
                          FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                          LEFT JOIN pg_roles r ON r.oid = a.grantee
                          WHERE a.grantee <> p.proowner AND a.privilege_type = 'EXECUTE')
             FROM pg_proc p
             WHERE p.oid = 'public.fukulow_receipt_discovery_organizations(uuid)'::regprocedure",
        )
        .fetch_one(&pools.admin)
        .await
        .unwrap();
    assert!(definer && ids_only);
    assert_eq!(
        settings,
        ["search_path=pg_catalog, pg_temp", "transaction_timeout=1s"]
    );
    assert_eq!(grantees, ["fukulow_sqlx_test_app"]);
    let visible: Vec<Uuid> = sqlx::query_scalar("SELECT organization_id FROM organizations")
        .fetch_all(&pools.app)
        .await
        .unwrap();
    assert!(visible.is_empty(), "tenant rows still require RLS context");

    let mut lock = pools.admin.begin().await.unwrap();
    sqlx::query("LOCK TABLE organizations IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *lock)
        .await
        .unwrap();
    let error = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        super::organizations::receipt_discovery_organizations(&pools.app, None),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(
        error.as_database_error().unwrap().code().as_deref(),
        Some("25P04")
    );
    lock.rollback().await.unwrap();
    assert_eq!(list(None).await, ids[..2]);
}
