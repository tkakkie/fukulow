use super::*;
use crate::messages::search::d3r::driving_candidates;
use sqlx::PgConnection;

pub(super) const PAGE: &str = include_str!("../../search/page.sql");
const REFERENCE: &str = include_str!("page_reference.sql");
pub(super) const LIMIT: usize = 20;
pub(super) type Row = (Uuid, String);

pub(super) async fn query_page(
    tx: &mut PgConnection,
    org: Uuid,
    scope: &[Uuid],
    tokens: &[&str],
    candidates: &[&str],
    before: (&str, Uuid),
) -> Result<Vec<Row>, sqlx::Error> {
    sqlx::query_as(PAGE)
        .bind(org)
        .bind(scope)
        .bind(candidates)
        .bind(tokens)
        .bind(before.0)
        .bind(before.1)
        .bind(LIMIT as i64)
        .fetch_all(tx)
        .await
}

pub(super) async fn reference_page(
    tx: &mut PgConnection,
    org: Uuid,
    scope: &[Uuid],
    tokens: &[&str],
    default: &str,
    before: (&str, Uuid),
) -> Result<Vec<Row>, sqlx::Error> {
    sqlx::query_as(REFERENCE)
        .bind(org)
        .bind(scope)
        .bind(default)
        .bind(tokens)
        .bind(before.0)
        .bind(before.1)
        .bind(LIMIT as i64)
        .fetch_all(tx)
        .await
}

pub(super) fn ranked<'a>(tokens: &[&'a str]) -> Vec<&'a str> {
    driving_candidates(
        tokens,
        tokens
            .iter()
            .copied()
            .max_by_key(|word| word.chars().count())
            .unwrap(),
    )
}

pub(super) async fn compare_pages(f: &Fixture, scope: &[Uuid], query: &str, total: usize) {
    let tokens: Vec<_> = query.split_whitespace().collect();
    let candidates = ranked(&tokens);
    let history = crate::database::organization_read_only(&f.pools.app, f.org, async |tx| {
        sqlx::query("SET LOCAL plan_cache_mode = force_generic_plan")
            .execute(&mut *tx)
            .await?;
        let mut history: Vec<Vec<Row>> = Vec::new();
        let mut before = ("infinity", Uuid::max());
        loop {
            let expected = reference_page(tx, f.org, scope, &tokens, candidates[0], before).await?;
            let actual = query_page(tx, f.org, scope, &tokens, &candidates, before).await?;
            assert_eq!(actual, expected, "{query}, before {before:?}");
            let last_page = expected.len() <= LIMIT;
            history.push(expected.into_iter().take(LIMIT).collect());
            if last_page {
                return Ok::<_, sqlx::Error>(history);
            }
            let (id, at) = history.last().unwrap().last().unwrap();
            before = (at, *id);
        }
    })
    .await
    .unwrap();
    assert_eq!(
        history.iter().map(Vec::len).sum::<usize>(),
        total,
        "{query}"
    );

    let mut cursor = Value::Null;
    let pages = history.len();
    for (i, rows) in history.into_iter().enumerate() {
        let response = page(f, &f.token, query, None, cursor.as_str()).await;
        assert_eq!(
            ids(&response),
            rows.into_iter().map(|(id, _)| id).collect::<Vec<_>>(),
            "{query}, page {}",
            i + 1,
        );
        cursor = response["next_cursor"].clone();
        assert_eq!(cursor.is_null(), i + 1 == pages, "{query}");
    }
}

async fn merge_fixture(f: &Fixture, scope: &[Uuid]) {
    for &channel in scope {
        bulk(f, channel, 1..=24, "開発 API ticket42", "10 days", false).await;
        bulk(f, channel, 25..=27, "開発 API", "1 day", false).await;
        bulk(f, channel, 28..=29, "開発 API ticket42", "2 hours", true).await;
    }
    for table in ["message_search_terms", "messages"] {
        sqlx::query(&format!("VACUUM ANALYZE {table}"))
            .execute(&f.pools.admin)
            .await
            .unwrap();
    }
}

async fn compare_fixture(f: &Fixture, scope: &[Uuid], churned: bool) {
    for (query, total) in [
        ("開発 api", 81),
        ("api 開発", 81),
        ("api", if churned { 171 } else { 81 }),
        ("開発", if churned { 126 } else { 81 }),
        ("開発 ticket42", 72),
        ("ticket42 開発", 72),
        ("unmatched", 0),
    ] {
        compare_pages(f, scope, query, total).await;
    }
}

#[fukulow_test::test]
async fn search_bounded_merge_matches_previous_query_before_churn(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let scope = [f.public, f.channel(false).await, f.channel(false).await];
    merge_fixture(&f, &scope).await;
    compare_fixture(&f, &scope, false).await;
}

#[fukulow_test::test]
async fn search_bounded_merge_matches_previous_query_after_churn(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let scope = [f.public, f.channel(false).await, f.channel(false).await];
    merge_fixture(&f, &scope).await;
    for channel in scope {
        bulk(
            &f,
            channel,
            30..=59,
            "API ticket office",
            "2 minutes",
            false,
        )
        .await;
        bulk(&f, channel, 60..=74, "開発 ticket4", "1 minute", false).await;
    }
    compare_fixture(&f, &scope, true).await;
}

#[fukulow_test::test]
async fn search_fallback_recovers_lookahead_after_body_recheck(pool: PgPool) {
    let f = Fixture::new(pool).await;
    bulk(&f, f.public, 1..=20, "needle match", "1 minute", false).await;
    bulk(
        &f,
        f.public,
        21..=21,
        "nee eed edl dle mat atc tch",
        "2 minutes",
        false,
    )
    .await;
    bulk(&f, f.public, 22..=24, "needle match", "3 minutes", false).await;
    compare_pages(&f, &[f.public], "needle match", 23).await;
}

async fn needle_plan(f: &Fixture) -> Value {
    crate::database::organization_read_only(&f.pools.app, f.org, async |tx| {
        sqlx::raw_sql(concat!(
            "SET LOCAL plan_cache_mode = force_generic_plan; PREPARE search_bound AS ",
            include_str!("../../search/page.sql")
        ))
        .execute(&mut *tx)
        .await?;
        let sql = format!(
            "EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE search_bound(
                    '{}', '{{{}}}', '{{nee}}', '{{needle}}', 'infinity', '{}', {LIMIT})",
            f.org,
            f.public,
            Uuid::max(),
        );
        let plan = sqlx::query_scalar(&sql)
            .persistent(false)
            .fetch_one(&mut *tx)
            .await?;
        sqlx::query("DEALLOCATE search_bound").execute(tx).await?;
        Ok::<_, sqlx::Error>(plan)
    })
    .await
    .unwrap()
}

fn assert_skips_fallback(plan: &Value) {
    let scope_scans: Vec<_> = super::paging::plan_nodes(&plan[0]["Plan"])
        .into_iter()
        .filter(|node| {
            node["Node Type"] == "Function Scan"
                && node["Function Name"] == "unnest"
                && node["Alias"]
                    .as_str()
                    .is_some_and(|alias| alias.starts_with("scope"))
        })
        .map(|node| node["Actual Loops"].as_u64().unwrap())
        .collect();
    assert_eq!(scope_scans, [1, 0], "{plan}");
}

#[fukulow_test::test]
async fn search_bound_includes_tied_lookahead_without_fallback(pool: PgPool) {
    let f = Fixture::new(pool).await;
    bulk(&f, f.public, 1..=24, "needle", "1 minute", false).await;
    compare_pages(&f, &[f.public], "needle", 24).await;

    let plan = needle_plan(&f).await;
    assert_skips_fallback(&plan);
}

#[fukulow_test::test]
async fn search_probe_rejects_before_message_visit_and_exhausted_stream_skips_fallback(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    bulk(&f, f.public, 1..=1, "needle", "1 day", false).await;
    bulk(&f, f.public, 2..=10, "need", "1 minute", false).await;
    let plan = needle_plan(&f).await;
    let nodes = super::paging::plan_nodes(&plan[0]["Plan"]);
    let message_visits: u64 = nodes
        .iter()
        .filter(|node| node["Relation Name"] == "messages")
        .map(|node| node["Actual Loops"].as_u64().unwrap())
        .sum();
    assert_eq!(message_visits, 1, "{plan}");
    assert_skips_fallback(&plan);
}

#[fukulow_test::test]
async fn search_fallback_matches_previous_query_for_224_channels_with_heavy_rejection(
    pool: PgPool,
) {
    let f = Fixture::new(pool).await;
    let mut scope = vec![f.public];
    for _ in 1..224 {
        scope.push(f.channel(false).await);
    }
    for (i, &channel) in scope.iter().enumerate() {
        if i < 23 {
            bulk(&f, channel, 1..=1, "開発 ticket42", "1 day", false).await;
        }
        bulk(&f, channel, 2..=24, "ticket4 ticket2", "1 minute", false).await;
    }
    compare_pages(&f, &scope, "開発 ticket42", 23).await;
    compare_pages(&f, &scope, "ticket42 開発", 23).await;
}
