use super::*;
use crate::messages::topics::projection::page_sql;
use sqlx::Row;

async fn seed_topics(pool: &PgPool, fixture: &Shared, count: i64) {
    sqlx::raw_sql(&format!(
        "INSERT INTO topics (organization_id, channel_id, id, name, first_seq, last_seq, message_count)
         SELECT '{org}', '{channel}', gen_random_uuid(), 'Page ' || n, n, n, 1
         FROM generate_series(1, {count}) n;
         INSERT INTO messages (organization_id, channel_id, id, seq, sender, client_message_id, body, topic_id)
         SELECT organization_id, channel_id, gen_random_uuid(), first_seq,
             CASE WHEN first_seq = 1 THEN '{viewer}'::uuid ELSE '{owner}'::uuid END,
             gen_random_uuid(), 'Before grant', id
         FROM topics WHERE (organization_id, channel_id) = ('{org}', '{channel}');
         INSERT INTO channel_message_sequences VALUES ('{org}', '{channel}', {count})
         ON CONFLICT (organization_id, channel_id) DO UPDATE SET seq = EXCLUDED.seq;",
        org = fixture.org, channel = fixture.channel, viewer = fixture.viewer, owner = fixture.owner,
    ))
    .execute(pool)
    .await
    .unwrap();
}

async fn advance_topics(pool: &PgPool, fixture: &Shared, count: i64) {
    sqlx::raw_sql(&format!(
        "INSERT INTO messages (organization_id, channel_id, id, seq, sender, client_message_id, body, topic_id)
         SELECT organization_id, channel_id, gen_random_uuid(), first_seq + {count},
             '{owner}', gen_random_uuid(), 'After grant', id
         FROM topics WHERE (organization_id, channel_id) = ('{org}', '{channel}');
         UPDATE topics SET last_seq = {count} + first_seq, message_count = 2
         WHERE (organization_id, channel_id) = ('{org}', '{channel}');
         UPDATE channel_message_sequences SET seq = {count} * 2
         WHERE (organization_id, channel_id) = ('{org}', '{channel}');
         ANALYZE;",
        org = fixture.org, channel = fixture.channel, owner = fixture.owner,
    ))
    .execute(pool)
    .await
    .unwrap();
}

fn visits(scan: &Value) -> f64 {
    let rows = [
        "Actual Rows",
        "Rows Removed by Filter",
        "Rows Removed by Join Filter",
        "Rows Removed by Index Recheck",
    ];
    scan["Actual Loops"].as_f64().unwrap()
        * rows
            .iter()
            .map(|key| scan[key].as_f64().unwrap_or(0.0))
            .sum::<f64>()
}

fn check_scans(node: &Value, bitmap_child: bool, case: &str, limit: i64, expect_inheritance: bool) {
    let table = node["Relation Name"].as_str().unwrap_or_default();
    let topic_or_snapshot = matches!(
        table,
        "topic_read_positions" | "unread_snapshot_totals" | "unread_snapshot_own"
    );
    if bitmap_child || table == "channel_read_positions" || topic_or_snapshot {
        assert!(visits(node) <= limit as f64, "{case}: {node}");
    }
    if topic_or_snapshot && !expect_inheritance {
        assert_eq!(node["Actual Loops"], 0, "{case}: {node}");
    }
    let bitmap = bitmap_child
        || ((table == "channel_read_positions" || topic_or_snapshot)
            && node["Node Type"] == "Bitmap Heap Scan");
    for child in node["Plans"].as_array().into_iter().flatten() {
        check_scans(child, bitmap, case, limit, expect_inheritance);
    }
}

async fn assert_page(
    tx: &mut PgConnection,
    args: &str,
    case: &str,
    limit: i64,
    rows: usize,
    frontier: i64,
    inherited: bool,
) {
    let explain: Value = sqlx::query_scalar(&format!(
        "EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE page({args})"
    ))
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    check_scans(&explain[0]["Plan"], false, case, limit, inherited);

    let result = sqlx::query(&format!("EXECUTE page({args})"))
        .fetch_all(tx)
        .await
        .unwrap();
    assert_eq!(result.len(), rows, "{case}");
    for row in result {
        assert!(row.get::<bool, _>("visible"), "{case}");
        assert_eq!(row.get::<i64, _>("read_seq"), frontier, "{case}");
        assert_eq!(
            row.get::<i64, _>("unread_count"),
            i64::from(inherited),
            "{case}"
        );
    }
}

async fn fixture_with_positions(pool: &PgPool, count: i64, enabled: bool) -> Shared {
    let fixture = Shared::private(pool, if enabled { 400 } else { 1 }).await;
    seed_topics(pool, &fixture, count).await;
    switch(pool, fixture.org, enabled).await;
    fixture.set_visibility(true).await;
    assert_eq!(
        fixture.pointer(pool, fixture.viewer).await.is_some(),
        enabled
    );
    advance_topics(pool, &fixture, count).await;
    fixture
}

async fn check_pages(fixture: &Shared, count: i64, limit: i64, inherited: bool, position: &str) {
    for mode in ["force_custom_plan", "force_generic_plan"] {
        let mut tx = scoped(&fixture.runtime, fixture.org).await;
        sqlx::raw_sql(&format!(
            "SET LOCAL plan_cache_mode = {mode}; PREPARE page AS {}",
            page_sql(),
        ))
        .execute(&mut *tx)
        .await
        .unwrap();
        let args = |before: &str| {
            format!(
                "'{}','{}',0,'{}',{},{before},{limit},true,NULL",
                fixture.org,
                fixture.viewer,
                fixture.channel,
                count * 2,
            )
        };
        let case = format!("{mode}, {count} Topics, {position}");
        if inherited {
            assert_page(
                &mut tx,
                &args("NULL"),
                &case,
                limit,
                count.min(limit) as usize,
                count,
                true,
            )
            .await;
        }
        if count > limit {
            let read_seq = if inherited { count } else { count * 2 };
            assert_page(
                &mut tx,
                &args(&(count + 4).to_string()),
                &case,
                limit,
                3,
                read_seq,
                inherited,
            )
            .await;
        }
        sqlx::raw_sql("DEALLOCATE page")
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.rollback().await.unwrap();
    }
}

#[fukulow_test::test]
async fn eager_short_page_position_visits_are_bounded(pool: PgPool) {
    let fixture = fixture_with_positions(&pool, 10, false).await;
    check_pages(&fixture, 10, 51, true, "current position").await;
}

#[fukulow_test::test]
async fn snapshot_short_page_position_visits_are_bounded(pool: PgPool) {
    let fixture = fixture_with_positions(&pool, 10, true).await;
    check_pages(&fixture, 10, 51, true, "snapshot position").await;
}

#[fukulow_test::test]
async fn full_and_final_pages_bound_visits_with_current_stale_or_absent_positions(pool: PgPool) {
    let fixture = fixture_with_positions(&pool, 3_000, false).await;
    check_pages(&fixture, 3_000, 6, true, "current position").await;

    sqlx::query(
        "UPDATE channel_read_positions SET membership_revision = 1
         WHERE (organization_id, channel_id, member_id) = ($1, $2, $3)",
    )
    .bind(fixture.org)
    .bind(fixture.channel)
    .bind(fixture.viewer)
    .execute(&pool)
    .await
    .unwrap();
    check_pages(&fixture, 3_000, 6, false, "stale position").await;

    sqlx::query(
        "DELETE FROM channel_read_positions
         WHERE (organization_id, channel_id, member_id) = ($1, $2, $3)",
    )
    .bind(fixture.org)
    .bind(fixture.channel)
    .bind(fixture.viewer)
    .execute(&pool)
    .await
    .unwrap();
    check_pages(&fixture, 3_000, 6, false, "absent position").await;
}
