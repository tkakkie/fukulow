use super::{organizations, seed};
use crate::messages::receipts::{BATCH_ROWS, HAS_EXPIRED_SQL, LIFETIME, purge_sql};
use serde_json::Value;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

const OLD_PROBE_SQL: &str = "WITH fukulow_context AS MATERIALIZED (
    SELECT set_config('fukulow.organization_id', $1::uuid::text, true) AS id,
           set_config('transaction_timeout', $3, true) AS timeout
)
SELECT data.expired FROM fukulow_context CROSS JOIN LATERAL (
    SELECT EXISTS (
        SELECT 1 FROM operation_receipts
        WHERE organization_id=$1 AND created_at <= now() - $2::interval
    ) AS expired
    WHERE fukulow_context.id IS NOT NULL OFFSET 0
) data";

const BACKLOG: i32 = 120_000;
const EXPIRY_INDEX: &str = "operation_receipts_expiry";

fn old_purge_sql() -> String {
    format!(
        "WITH expired AS MATERIALIZED (\
            SELECT actor, operation_id FROM operation_receipts \
            WHERE organization_id=$1 AND created_at <= now() - $2::interval \
            ORDER BY created_at, actor, operation_id LIMIT {BATCH_ROWS} FOR UPDATE SKIP LOCKED) \
         DELETE FROM operation_receipts r USING expired e \
         WHERE r.organization_id=$1 AND r.actor=e.actor AND r.operation_id=e.operation_id",
    )
}

struct Organizations {
    empty: Uuid,
    expired: Uuid,
    fresh: Uuid,
    mixed: Uuid,
    cutoff: Uuid,
}

async fn fixture(pool: &PgPool) -> Organizations {
    let orgs = organizations(pool, 40).await;
    seed(pool, orgs[1], BACKLOG, 0).await;
    seed(pool, orgs[3], 1, 1).await;
    for &org in &orgs[4..10] {
        seed(pool, org, 0, 2).await;
    }
    seed(pool, orgs[2], 0, 2).await;
    Organizations {
        empty: orgs[0],
        expired: orgs[1],
        fresh: orgs[2],
        mixed: orgs[3],
        cutoff: orgs[4],
    }
}

fn nodes(plan: &Value) -> impl Iterator<Item = &Value> {
    fn collect<'a>(plan: &'a Value, found: &mut Vec<&'a Value>) {
        found.push(plan);
        if let Some(children) = plan["Plans"].as_array() {
            for child in children {
                collect(child, found);
            }
        }
    }

    let mut found = Vec::new();
    collect(plan, &mut found);
    found.into_iter()
}

fn row_work(node: &Value) -> f64 {
    let rows: f64 = [
        "Actual Rows",
        "Rows Removed by Filter",
        "Rows Removed by Index Recheck",
        "Rows Removed by Join Filter",
    ]
    .iter()
    .map(|property| node[*property].as_f64().unwrap_or(0.0))
    .sum();
    rows * node["Actual Loops"].as_f64().unwrap()
}

fn is_bounded_index_plan(plan: &Value, max_rows: u64) -> bool {
    nodes(plan).any(|node| node["Index Name"] == EXPIRY_INDEX && node["Actual Loops"] == 1)
        && nodes(plan).all(|node| row_work(node) <= max_rows as f64)
}

async fn explain(connection: &mut PgConnection, execution: &str) -> Value {
    let result: Value = sqlx::query_scalar(&format!(
        "EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE {execution}"
    ))
    .fetch_one(connection)
    .await
    .unwrap();
    result[0]["Plan"].clone()
}

async fn explain_purge(connection: &mut PgConnection, statement: &str, org: Uuid) -> Value {
    let mut tx = sqlx::Acquire::begin(connection).await.unwrap();
    crate::database::set_organization(&mut tx, org)
        .await
        .unwrap();
    let plan = explain(&mut tx, &format!("{statement}('{org}', '{LIFETIME}')")).await;
    tx.rollback().await.unwrap();
    plan
}

#[fukulow_test::test]
async fn bounded_probe_plan(pool: PgPool) {
    // Autovacuum can make the old probe's index-only scan cheap by marking
    // the backlog pages all-visible. Keep the fixture freshly inserted.
    // A target of 500 samples up to 150,000 rows, covering the sparse
    // Organizations whose estimated count can change the old purge's scan.
    sqlx::query(
        "ALTER TABLE operation_receipts SET (autovacuum_enabled = false),
         ALTER COLUMN organization_id SET STATISTICS 500",
    )
    .execute(&pool)
    .await
    .unwrap();
    let orgs = fixture(&pool).await;
    sqlx::query("ANALYZE operation_receipts")
        .execute(&pool)
        .await
        .unwrap();
    let app = crate::test_app_pool(pool).await;
    let mut connection = app.acquire().await.unwrap();
    sqlx::raw_sql(&format!(
        "PREPARE receipt_probe(uuid, text, text) AS {HAS_EXPIRED_SQL};
         PREPARE old_receipt_probe(uuid, text, text) AS {OLD_PROBE_SQL};
         PREPARE receipt_purge(uuid, text) AS {};
         PREPARE old_receipt_purge(uuid, text) AS {}",
        purge_sql(),
        old_purge_sql()
    ))
    .execute(&mut *connection)
    .await
    .unwrap();

    // Disable the probe timeout for instrumentation, so a slow negative
    // control still returns its plan and row counts.
    for mode in ["force_custom_plan", "force_generic_plan"] {
        sqlx::query(&format!("SET plan_cache_mode = {mode}"))
            .execute(&mut *connection)
            .await
            .unwrap();
        for org in [orgs.empty, orgs.fresh, orgs.expired] {
            let plan = explain(
                &mut connection,
                &format!("receipt_probe('{org}', '{LIFETIME}', '0')"),
            )
            .await;
            assert!(is_bounded_index_plan(&plan, 1), "{mode}, {org}: {plan}");
            eprintln!("Probe {mode}, {org}: {plan}");
        }
        for (org, expected) in [(orgs.fresh, 0), (orgs.expired, BATCH_ROWS)] {
            let plan = explain_purge(&mut connection, "receipt_purge", org).await;
            assert!(
                is_bounded_index_plan(&plan, BATCH_ROWS),
                "{mode}, {org}: {plan}"
            );
            assert!(
                nodes(&plan).any(|node| node["Alias"] == "r"
                    && node["Node Type"] != "ModifyTable"
                    && row_work(node) == expected as f64
                    && (expected == 0 || node["Node Type"] == "Tid Scan")),
                "{mode}, {org}: {plan}"
            );
            eprintln!("Purge {mode}, {org}: {plan}");
        }
    }

    sqlx::query("SET plan_cache_mode = force_generic_plan")
        .execute(&mut *connection)
        .await
        .unwrap();
    let fresh = orgs.fresh;
    let old = explain(
        &mut connection,
        &format!("old_receipt_probe('{fresh}', '{LIFETIME}', '0')"),
    )
    .await;
    assert!(!is_bounded_index_plan(&old, 1), "{old}");
    assert!(
        nodes(&old).any(|node| node["Node Type"] == "Seq Scan"
            && node["Relation Name"] == "operation_receipts"
            && node["Rows Removed by Filter"].as_f64().unwrap_or(0.0) >= f64::from(BACKLOG)),
        "{old}"
    );
    eprintln!("Old generic probe: {old}");

    let old = explain_purge(&mut connection, "old_receipt_purge", orgs.expired).await;
    assert!(!is_bounded_index_plan(&old, BATCH_ROWS), "{old}");
    assert!(
        nodes(&old).any(|node| node["Relation Name"] == "operation_receipts"
            && node["Alias"] == "r"
            && row_work(node) >= f64::from(BACKLOG)),
        "{old}"
    );
    eprintln!("Old generic purge: {old}");
}

#[fukulow_test::test]
async fn oldest_receipt_probe_matches_exists(pool: PgPool) {
    let orgs = fixture(&pool).await;
    let app = crate::test_app_pool(pool).await;
    for (org, expected) in [
        (orgs.empty, false),
        (orgs.expired, true),
        (orgs.fresh, false),
        (orgs.mixed, true),
        (orgs.cutoff, true),
    ] {
        let mut tx = app.begin().await.unwrap();
        if org == orgs.cutoff {
            // Seed and compare at the same transaction timestamp.
            crate::database::set_organization(&mut tx, org)
                .await
                .unwrap();
            sqlx::query(
                "UPDATE operation_receipts SET created_at = now() - $2::interval
                 WHERE organization_id = $1",
            )
            .bind(org)
            .bind(LIFETIME)
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        for sql in [OLD_PROBE_SQL, HAS_EXPIRED_SQL] {
            let actual: bool = sqlx::query_scalar(sql)
                .bind(org)
                .bind(LIFETIME)
                .bind("0")
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            assert_eq!(actual, expected, "Organization {org}: {sql}");
        }
        tx.rollback().await.unwrap();
    }
}
