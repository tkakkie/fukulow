use super::*;
use crate::messages::{topics::projection::page_sql_in_direction, unread::LIST_COUNTS_SQL};

fn nodes(root: &Value) -> Vec<&Value> {
    let mut all = vec![root];
    for child in root["Plans"].as_array().into_iter().flatten() {
        all.extend(nodes(child));
    }
    all
}

fn probes(plan: &[&Value], table: &str, enabled: bool, expected_max: i64) {
    assert!(plan.iter().any(|n| n["Relation Name"] == table), "{table}");
    let scans: Vec<_> = plan
        .iter()
        .filter(|n| n["Relation Name"] == table && n["Actual Loops"].as_i64().unwrap() > 0)
        .collect();
    if !enabled {
        assert!(scans.is_empty(), "{table}: {scans:?}");
        return;
    }
    assert_eq!(scans.len(), 1, "{table}: {plan:?}");
    let scan = scans[0];
    let loops = scan["Actual Loops"].as_i64().unwrap();
    assert!((1..=expected_max).contains(&loops), "{scan}");
    let qual = scan["Index Cond"].as_str().unwrap_or_default();
    for key in [
        "organization_id",
        "channel_id",
        "frontier",
        "snapshot_id",
        "topic_id",
    ] {
        assert!(qual.contains(key), "{key}: {scan}");
    }
    if table == "unread_snapshot_own" {
        assert!(qual.contains("member_id"), "{scan}");
    }
}

async fn explain(tx: &mut PgConnection, query: &str) -> Value {
    sqlx::query_scalar(&format!(
        "EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) EXECUTE {query}"
    ))
    .fetch_one(tx)
    .await
    .unwrap()
}

#[fukulow_test::test]
async fn snapshot_counts_and_projection_plans_bound_probes_in_both_modes(pool: PgPool) {
    for enabled in [false, true] {
        let f = Shared::private(&pool, 100).await;
        for n in 1..=24 {
            historical_post(
                &pool,
                f.org,
                f.viewer,
                f.channel,
                Some(&format!("Plan {n}")),
            )
            .await;
        }
        // Spread returning authorship below the cutoff over 480 original Topics.
        sqlx::query(
            "INSERT INTO topics(organization_id,channel_id,id,name,message_count)
            SELECT $1,$2,gen_random_uuid(),'Empty '||n,0 FROM generate_series(1,480) n",
        )
        .bind(f.org)
        .bind(f.channel)
        .execute(&pool)
        .await
        .unwrap();
        if enabled {
            switch(&pool, f.org, true).await;
        }
        f.set_visibility(true).await;
        f.post(None).await;
        for n in 1..=24 {
            historical_post(&pool, f.org, f.owner, f.channel, Some(&format!("Plan {n}"))).await;
        }
        let no_own = f.cohort[0];
        for mode in ["force_custom_plan", "force_generic_plan"] {
            let mut tx = scoped(&f.runtime, f.org).await;
            sqlx::raw_sql(&format!(
                "SET LOCAL plan_cache_mode={mode};
                 PREPARE sc(uuid,uuid,bigint,uuid[]) AS {LIST_COUNTS_SQL};
                 PREPARE sp AS {};",
                page_sql_in_direction(false)
            ))
            .execute(&mut *tx)
            .await
            .unwrap();
            for member in [f.viewer, no_own] {
                let count = explain(
                    &mut tx,
                    &format!(
                        "sc('{}','{member}',0,ARRAY['{}']::uuid[])",
                        f.org, f.channel
                    ),
                )
                .await;
                let plan = nodes(&count[0]["Plan"]);
                assert!(!plan.iter().any(|n| n["Relation Name"] == "messages"));
                assert_eq!(
                    plan.iter()
                        .filter(|n| n["Relation Name"] == "topics")
                        .count(),
                    1
                );
                probes(&plan, "unread_snapshot_totals", enabled, 24);
                probes(
                    &plan,
                    "unread_snapshot_own",
                    enabled && member == f.viewer,
                    24,
                );
                for limit in [1_i64, 9] {
                    let page = explain(
                        &mut tx,
                        &format!(
                            "sp('{}','{member}',0,'{}',48,49,{limit},true,NULL)",
                            f.org, f.channel
                        ),
                    )
                    .await;
                    let plan = nodes(&page[0]["Plan"]);
                    let positions = plan
                        .iter()
                        .find(|n| n["Subplan Name"] == "CTE page_positions")
                        .unwrap();
                    let bounded = nodes(positions);
                    assert!(bounded.iter().any(|n| n["Node Type"] == "Limit"
                        && n["Actual Rows"].as_f64() == Some(limit as f64)));
                    let explicit = bounded
                        .iter()
                        .find(|n| {
                            n["Relation Name"] == "topic_read_positions"
                                && n["Actual Loops"].as_i64().unwrap() > 0
                        })
                        .unwrap();
                    assert_eq!(explicit["Actual Loops"], limit);
                    probes(&bounded, "unread_snapshot_totals", enabled, limit);
                    probes(
                        &bounded,
                        "unread_snapshot_own",
                        enabled && member == f.viewer,
                        limit,
                    );
                }
            }
            sqlx::raw_sql("DEALLOCATE sc; DEALLOCATE sp")
                .execute(&mut *tx)
                .await
                .unwrap();
            tx.rollback().await.unwrap();
        }
    }
}
