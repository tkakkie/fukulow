use super::*;

const SEED: &str =
    include_str!("../../../../../../load/sql-probes/519-unread-counts/sql/setwise-seed.sql");
const MODES: [&str; 2] = ["force_custom_plan", "force_generic_plan"];

fn children(node: &Value) -> impl Iterator<Item = &Value> {
    node["Plans"].as_array().into_iter().flatten()
}

fn collect<'a>(node: &'a Value, nodes: &mut Vec<&'a Value>) {
    nodes.push(node);
    for child in children(node) {
        collect(child, nodes);
    }
}

fn is_candidate(node: &Value) -> bool {
    node["Node Type"] == "CTE Scan" && node["CTE Name"] == "unread_topics"
}

fn uses_channel_index(node: &Value) -> bool {
    match node["Node Type"].as_str() {
        Some("Index Scan" | "Index Only Scan" | "Bitmap Index Scan") => {
            node["Index Cond"].as_str().is_some_and(|cond| {
                cond.split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_')
                    .any(|identifier| identifier == "channel_id")
            })
        }
        Some("Bitmap Heap Scan" | "BitmapAnd") => children(node).any(uses_channel_index),
        Some("BitmapOr") => children(node).all(uses_channel_index),
        _ => false,
    }
}

fn uses_candidates(node: &Value) -> bool {
    is_candidate(node)
        || children(node)
            .filter(|child| is_join_input(child))
            .any(uses_candidates)
}

fn is_join_input(node: &Value) -> bool {
    !matches!(
        node["Parent Relationship"].as_str(),
        Some("InitPlan" | "SubPlan")
    )
}

fn collect_join_inputs<'a>(node: &'a Value, nodes: &mut Vec<&'a Value>) {
    nodes.push(node);
    for child in children(node).filter(|child| is_join_input(child)) {
        collect_join_inputs(child, nodes);
    }
}

fn topic_append_join(node: &Value) -> Option<(&Value, &Value)> {
    // Find the Topic append relation on the opposite input from unread_topics.
    // Main counts use a scalar subplan outside these join inputs.
    let inputs: Vec<_> = children(node)
        .filter(|child| is_join_input(child))
        .collect();
    if node.get("Join Type").is_some() && inputs.len() == 2 {
        for (candidate, other) in [(inputs[0], inputs[1]), (inputs[1], inputs[0])] {
            if uses_candidates(candidate) {
                let mut nodes = Vec::new();
                collect_join_inputs(other, &mut nodes);
                if nodes
                    .iter()
                    .any(|n| n["Relation Name"] == "message_append_counts")
                {
                    return Some((node, other));
                }
            }
        }
    }
    inputs.into_iter().find_map(topic_append_join)
}

fn assert_setwise_plan(root: &Value, mode: &str, large: bool) {
    let mut nodes = Vec::new();
    collect(root, &mut nodes);
    let scans: Vec<_> = nodes.iter().copied().filter(|n| is_candidate(n)).collect();
    // D-100 has sequence rows only for the four hot Channels.
    let active_channels = if large { 200 } else { 4 };
    assert_eq!(scans.len(), 1, "{mode}: {root:#}");
    let loops = scans[0]["Actual Loops"].as_f64().unwrap();
    assert_eq!(loops, f64::from(active_channels), "{mode}: {root:#}");
    let rows = scans[0]["Actual Rows"].as_f64().unwrap();
    let unread = 108;
    assert_eq!((rows * loops).round(), unread as f64, "{mode}: {root:#}");
    let producer = nodes
        .iter()
        .find(|n| n["Subplan Name"] == "CTE unread_topics")
        .unwrap();
    let mut producer_nodes = Vec::new();
    collect(producer, &mut producer_nodes);
    let reads_topics = |n: &&Value| n["Relation Name"] == "topics";
    let topic_scans: Vec<_> = nodes.iter().copied().filter(reads_topics).collect();
    assert_eq!(topic_scans.len(), 1);
    for scan in topic_scans {
        assert!(
            uses_channel_index(scan),
            "{mode}: topics must use channel_id in an index condition: {scan:#}"
        );
    }
    assert_eq!(
        producer_nodes.iter().copied().filter(reads_topics).count(),
        1
    );
    assert_eq!(
        nodes
            .iter()
            .filter(|n| n["Relation Name"] == "channel_read_positions")
            .count(),
        1,
        "{mode}: Topic candidates must reuse the outer Channel position"
    );

    let (join, append_input) =
        topic_append_join(root).unwrap_or_else(|| panic!("{mode}: {root:#}"));
    let mut append_nodes = Vec::new();
    collect_join_inputs(append_input, &mut append_nodes);
    assert!(
        [join]
            .into_iter()
            .chain(append_nodes.iter().copied())
            .any(|n| {
                ["Index Cond", "Hash Cond", "Merge Cond", "Join Filter"]
                    .iter()
                    .any(|key| {
                        n[key]
                            .as_str()
                            .is_some_and(|cond| cond.contains("scope_id") && cond.contains("t.id"))
                    })
            }),
        "{mode}: Topic id must key the append join: {join:#}"
    );
    let append_scans: Vec<_> = append_nodes
        .into_iter()
        .filter(|n| {
            n["Relation Name"] == "message_append_counts"
                || n["Index Name"] == "message_append_counts_pkey"
        })
        .collect();
    assert!(
        append_scans.iter().all(|n| {
            n["Node Type"] != "Seq Scan"
                || (!large && n["Actual Loops"].as_i64().unwrap() <= i64::from(active_channels))
        }),
        "{mode}: {append_scans:#?}"
    );
    if large {
        // The root includes buffer usage from all descendants.
        assert_eq!(root["Temp Read Blocks"], 0, "{mode}: {root:#}");
        assert_eq!(root["Temp Written Blocks"], 0, "{mode}: {root:#}");
        assert!(
            append_scans.iter().any(|n| {
                n["Index Name"] == "message_append_counts_pkey"
                    && matches!(
                        n["Node Type"].as_str(),
                        Some("Index Scan" | "Index Only Scan" | "Bitmap Index Scan")
                    )
                    && n["Actual Loops"].as_i64().unwrap() > 0
            }),
            "{mode}: {append_scans:#?}"
        );
        let blocks: i64 = append_scans
            .iter()
            .map(|n| {
                n["Shared Hit Blocks"].as_i64().unwrap_or(0)
                    + n["Shared Read Blocks"].as_i64().unwrap_or(0)
            })
            .sum();
        assert!(
            blocks <= 4 * unread + 64,
            "{mode}: {unread} unread Topics, {blocks} append buffers: {append_scans:#?}"
        );
        eprintln!("SETWISE {mode} unread_topics={unread} append_buffers={blocks}");
    }
    let mut work = MentionWork::default();
    mention_work(root, &mut work);
    assert!(
        work.loops <= (unread + 200) as f64 && work.buffers <= 4 * (unread + 200) + 64,
        "{mode}: {work:?}"
    );
}

async fn assert_fixture(pool: &PgPool, large: bool) {
    let mut seed = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('setwise.large', $1, true)")
        .bind(if large { "on" } else { "off" })
        .execute(&mut *seed)
        .await
        .unwrap();
    sqlx::raw_sql(SEED).execute(&mut *seed).await.unwrap();
    if !large {
        // Empty Topics make the relation large enough to test index selection
        // while leaving the four active slices and append counts unchanged.
        sqlx::query(
            "INSERT INTO topics (organization_id, channel_id, id, name, message_count)
             SELECT c.org, c.id, gen_random_uuid(), 'Empty ' || t.n, 0
             FROM fixture_channels c CROSS JOIN generate_series(1, 20) t(n)
             WHERE c.n > 4",
        )
        .execute(&mut *seed)
        .await
        .unwrap();
    }
    seed.commit().await.unwrap();
    sqlx::query("VACUUM (FREEZE, ANALYZE)")
        .execute(pool)
        .await
        .unwrap();

    let (rows, orgs): (i64, i64) = sqlx::query_as(
        "SELECT count(*), count(DISTINCT organization_id) FROM message_append_counts",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    let org: Uuid = sqlx::query_scalar("SELECT md5('setwise-org-1')::uuid")
        .fetch_one(pool)
        .await
        .unwrap();
    let viewer: Uuid = sqlx::query_scalar("SELECT md5('setwise-member-1-2')::uuid")
        .fetch_one(pool)
        .await
        .unwrap();
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM channels WHERE organization_id=$1 ORDER BY lower(name COLLATE \"C\"), id",
    )
    .bind(org)
    .fetch_all(pool)
    .await
    .unwrap();
    let (members, topics): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM users WHERE organization_id=$1), (SELECT count(*) FROM topics WHERE organization_id=$1)"
    ).bind(org).fetch_one(pool).await.unwrap();
    assert_eq!(ids.len(), 200);
    assert_eq!(members, 4000);
    assert_eq!(topics, 4028);
    if large {
        assert!(rows >= 20_000 && orgs == 3, "{rows} {orgs}");
    } else {
        assert_eq!((rows, orgs), (216, 1));
    }
    sqlx::raw_sql(
        "ALTER TABLE topics FORCE ROW LEVEL SECURITY;
         ALTER TABLE message_append_counts FORCE ROW LEVEL SECURITY;
         ALTER TABLE channel_message_sequences FORCE ROW LEVEL SECURITY;",
    )
    .execute(pool)
    .await
    .unwrap();
    let app = crate::test_app_pool(pool.clone()).await;
    let binds = ids
        .iter()
        .map(|id| format!("'{id}'"))
        .collect::<Vec<_>>()
        .join(",");
    let execute = format!("EXECUTE setwise_counts('{org}','{viewer}',0,ARRAY[{binds}]::uuid[])");
    // Use the Topic drift flag to surface the intermediate type through the list.
    let check_others = LIST_COUNTS_SQL.replace(
        "u.unread_count < 0",
        "pg_typeof(t.others) <> 'bigint'::regtype",
    );
    assert_ne!(check_others, LIST_COUNTS_SQL);
    let check_others = format!("SELECT bool_or(count_drift) FROM ({check_others}) counts");
    for mode in MODES {
        crate::database::organization_read_only(&app, org, async |tx| {
            sqlx::query(&format!("SET LOCAL plan_cache_mode={mode}")).execute(&mut *tx).await?;
            sqlx::query("SET LOCAL jit=off").execute(&mut *tx).await?;
            sqlx::query("SET LOCAL work_mem = '4MB'").execute(&mut *tx).await?;
            let rls: (bool, bool, bool, bool) = sqlx::query_as(
                "SELECT NOT (rolsuper OR rolbypassrls), row_security_active('message_append_counts'),
                    row_security_active('topics'), row_security_active('channel_message_sequences')
                 FROM pg_roles WHERE rolname=current_user"
            ).fetch_one(&mut *tx).await?;
            assert_eq!(rls, (true, true, true, true));
            sqlx::raw_sql(&format!(
                "PREPARE setwise_counts(uuid,uuid,bigint,uuid[]) AS {LIST_COUNTS_SQL}"
            )).execute(&mut *tx).await?;
            let plan: Value = sqlx::query_scalar(&format!(
                "EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) {execute}"
            )).fetch_one(&mut *tx).await?;
            let cached: (i64, i64) = sqlx::query_as(
                "SELECT custom_plans,generic_plans FROM pg_prepared_statements WHERE name='setwise_counts'"
            ).fetch_one(&mut *tx).await?;
            assert_eq!(cached, if mode == MODES[0] { (1, 0) } else { (0, 1) });
            sqlx::query("DEALLOCATE setwise_counts").execute(&mut *tx).await?;
            assert_setwise_plan(&plan[0]["Plan"], mode, large);
            let wrong_type: bool = sqlx::query_scalar(&check_others).bind(org).bind(viewer)
                .bind(0_i64).bind(&ids).fetch_one(tx).await?;
            assert!(!wrong_type, "{mode}: Topic append totals must be bigint");
            Ok::<_, sqlx::Error>(())
        }).await.unwrap();
    }
    app.close().await;
}

#[fukulow_test::test]
async fn unread_topic_appends_join_once_on_d100(pool: PgPool) {
    assert_fixture(&pool, false).await;
}

#[fukulow_test::test]
async fn unread_topic_appends_use_bounded_primary_key_on_d1000(pool: PgPool) {
    assert_fixture(&pool, true).await;
}
