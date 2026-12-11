use super::*;
use crate::messages::topics::projection::page_sql;
use crate::messages::unread::LIST_COUNTS_SQL;
use sqlx::{Row, postgres::PgRow};

const PLAN_MODES: [&str; 2] = ["force_custom_plan", "force_generic_plan"];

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
        assert!(
            node["Actual Loops"].as_f64().unwrap() <= limit as f64,
            "{case}: {node}"
        );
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

fn check_snapshot_keys(plan: &Value, case: &str) {
    let mut scans = [0; 2];
    let mut pending = vec![plan];
    while let Some(node) = pending.pop() {
        pending.extend(node["Plans"].as_array().into_iter().flatten());
        let own = match node["Relation Name"].as_str() {
            Some("unread_snapshot_own") => true,
            Some("unread_snapshot_totals") => false,
            _ => continue,
        };
        let loops = node["Actual Loops"].as_f64().unwrap();
        if loops == 0.0 {
            continue;
        }
        scans[usize::from(own)] += 1;
        assert!(loops <= 51.0 && visits(node) <= 51.0, "{case}: {node}");
        let cond = node["Index Cond"].as_str().unwrap_or_default();
        assert!(
            !cond.contains(" OR ") && !cond.contains("NOT "),
            "{case}: {node}"
        );
        let equality_keys: Vec<_> = cond
            .split(" AND ")
            .filter_map(|clause| clause.trim_start_matches('(').split_once(" = "))
            .filter(|(_, value)| !value.starts_with("ANY ") && !value.starts_with("ALL "))
            .map(|(key, _)| key)
            .collect();
        let keys = [
            "organization_id",
            "channel_id",
            "frontier",
            "snapshot_id",
            "topic_id",
        ];
        for key in keys.into_iter().chain(own.then_some("member_id")) {
            assert!(equality_keys.contains(&key), "{case}: {key}: {node}");
        }
    }
    assert_eq!(scans, [1, 1], "{case}");
}

async fn prepare_page(fixture: &Shared, mode: &str) -> Transaction<'static, Postgres> {
    let mut tx = scoped(&fixture.runtime, fixture.org).await;
    sqlx::raw_sql(&format!(
        "SET LOCAL plan_cache_mode = {mode}; PREPARE page AS {}",
        page_sql(),
    ))
    .execute(&mut *tx)
    .await
    .unwrap();
    tx
}

async fn explain(tx: &mut PgConnection, execute: &str) -> Value {
    let plan: Value = sqlx::query_scalar(&format!(
        "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE {execute}"
    ))
    .fetch_one(tx)
    .await
    .unwrap();
    plan[0]["Plan"].clone()
}

async fn page_with_visit_bound(
    tx: &mut PgConnection,
    args: &str,
    case: &str,
    fetch_limit: i64,
    inherited: bool,
) -> Vec<PgRow> {
    let plan = explain(tx, &format!("page({args})")).await;
    check_scans(&plan, false, case, fetch_limit, inherited);

    sqlx::query(&format!("EXECUTE page({args})"))
        .fetch_all(tx)
        .await
        .unwrap()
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
    let result = page_with_visit_bound(tx, args, case, limit, inherited).await;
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
    for mode in PLAN_MODES {
        let mut tx = prepare_page(fixture, mode).await;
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
        let read_seq = if inherited { count } else { count * 2 };
        assert_page(
            &mut tx,
            &args("NULL"),
            &case,
            limit,
            count.min(limit) as usize,
            read_seq,
            inherited,
        )
        .await;
        if count > limit {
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
async fn small_snapshot_with_own_rows_uses_bounded_full_key_probes(pool: PgPool) {
    let fixture = Shared::private(&pool, 100).await;
    // Five returning authors across ten Topics land exactly at the 5% cutoff.
    let authors = [
        fixture.viewer,
        fixture.cohort[0],
        fixture.cohort[1],
        fixture.cohort[2],
        fixture.cohort[3],
    ];
    for n in 1..=10 {
        let name = format!("Page {n}");
        for author in std::iter::once(fixture.owner).chain(authors) {
            historical_post(&pool, fixture.org, author, fixture.channel, Some(&name)).await;
        }
    }
    switch(&pool, fixture.org, true).await;
    fixture.set_visibility(true).await;
    let (frontier, _, has_own) = fixture.pointer(&pool, fixture.viewer).await.unwrap();
    assert_eq!(frontier, 60);
    assert!(has_own);
    let own_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM unread_snapshot_own WHERE organization_id = $1 AND channel_id = $2",
    )
    .bind(fixture.org)
    .bind(fixture.channel)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(own_rows, 50);
    for n in 1..=10 {
        fixture.post(Some(&format!("Page {n}"))).await;
    }
    sqlx::raw_sql("ANALYZE").execute(&pool).await.unwrap();

    for mode in PLAN_MODES {
        let mut tx = prepare_page(&fixture, mode).await;
        sqlx::raw_sql(&format!("PREPARE counts AS {LIST_COUNTS_SQL}"))
            .execute(&mut *tx)
            .await
            .unwrap();
        let page = format!(
            "page('{}','{}',0,'{}',70,NULL,51,true,NULL)",
            fixture.org, fixture.viewer, fixture.channel
        );
        let counts = format!(
            "counts('{}','{}',0,ARRAY['{}']::uuid[])",
            fixture.org, fixture.viewer, fixture.channel
        );
        for (query, is_page) in [(&page, true), (&counts, false)] {
            let plan = explain(&mut tx, query).await;
            let case = format!("{mode}: {query}");
            if is_page {
                check_scans(&plan, false, &case, 51, true);
            }
            check_snapshot_keys(&plan, &case);
        }
        let rows = sqlx::query(&format!("EXECUTE {page}"))
            .fetch_all(&mut *tx)
            .await
            .unwrap();
        assert_eq!(rows.len(), 10, "{mode}");
        for row in rows {
            assert!(row.get::<bool, _>("visible"), "{mode}");
            assert_eq!(row.get::<i64, _>("read_seq"), frontier, "{mode}");
            assert_eq!(row.get::<i64, _>("unread_count"), 1, "{mode}");
        }
        let row = sqlx::query(&format!("EXECUTE {counts}"))
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        assert_eq!(row.get::<i64, _>("unread_count"), 10, "{mode}");
        sqlx::raw_sql("DEALLOCATE page; DEALLOCATE counts")
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.rollback().await.unwrap();
    }
}

#[fukulow_test::test]
async fn mixed_short_page_uses_persisted_topic_positions_with_bounded_visits(pool: PgPool) {
    // A full position scan would exceed the visit cap.
    let fixture = Shared::private(&pool, 400).await;
    fixture.post(Some("First")).await;
    fixture.post(Some("Second")).await;
    fixture.set_visibility(true).await;
    let first = fixture.post(Some("First")).await;
    fixture.post(None).await;
    let second = fixture.post(Some("Second")).await;
    fixture.post(Some("First")).await;
    fixture.post(None).await;
    fixture.post(Some("Second")).await;
    let last = fixture.post(Some("Second")).await;

    let read_position = async |message: &Value| {
        let seq = message["created_seq"].as_i64().unwrap();
        let topic = Uuid::parse_str(message["topic_id"].as_str().unwrap()).unwrap();
        assert_eq!(fixture.mark(Some(message), seq).await["read_seq"], seq);
        (Some(topic), seq)
    };
    let (first_id, first_read) = read_position(&first).await;
    let (second_id, second_read) = read_position(&second).await;
    sqlx::query("ANALYZE channel_read_positions, topic_read_positions")
        .execute(&pool)
        .await
        .unwrap();

    let expected = [
        (second_id, second_read, 2),
        (None, 0, 0),
        (first_id, first_read, 1),
        (None, 0, 0),
    ];
    let limit = 50;
    let fetch_limit = limit + 1;
    let args = format!(
        "'{}','{}',0,'{}',{},NULL,{fetch_limit},false,NULL",
        fixture.org, fixture.viewer, fixture.channel, last["created_seq"],
    );
    for mode in PLAN_MODES {
        let mut tx = prepare_page(&fixture, mode).await;
        let rows = page_with_visit_bound(&mut tx, &args, mode, fetch_limit, true).await;
        assert_eq!(rows.len(), expected.len(), "{mode}");
        for (row, expected) in rows.iter().zip(expected) {
            assert!(row.get::<bool, _>("visible"), "{mode}");
            let actual = (
                row.get::<Option<Uuid>, _>("topic_id"),
                row.get::<i64, _>("read_seq"),
                row.get::<i64, _>("unread_count"),
            );
            assert_eq!(actual, expected, "{mode}");
        }
        sqlx::raw_sql("DEALLOCATE page")
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.rollback().await.unwrap();
    }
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
