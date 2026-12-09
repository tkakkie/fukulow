use super::*;
use crate::messages::{edit::storage, log};

fn nodes(plan: &Value) -> Vec<&Value> {
    let mut pending = vec![plan];
    let mut all = Vec::new();
    while let Some(node) = pending.pop() {
        all.push(node);
        if let Some(children) = node["Plans"].as_array() {
            pending.extend(children);
        }
    }
    all
}

#[fukulow_test::test]
async fn edit_write_and_current_state_plans_use_scoped_message_keys_under_rls(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let (mention, _) = f.member().await;
    let root = f
        .post(
            &f.token,
            f.channel,
            &format!("oldneedle @{{member:{mention}}}"),
        )
        .await;
    sqlx::query("INSERT INTO messages (organization_id,id,channel_id,seq,sender,client_message_id,body)
        SELECT $1,gen_random_uuid(),$2,n,$3,gen_random_uuid(),'plan fixture' FROM generate_series(2,5001) n")
        .bind(f.org).bind(f.channel).bind(f.actor).execute(&f.pool).await.unwrap();
    sqlx::raw_sql("ANALYZE messages; ANALYZE message_mentions")
        .execute(&f.pool)
        .await
        .unwrap();

    let mut tx = f.state.pool.begin().await.unwrap();
    crate::database::set_organization(&mut tx, f.org)
        .await
        .unwrap();
    sqlx::raw_sql(&format!(
        "SET LOCAL jit=off;
         PREPARE edit_current AS {};
         PREPARE edit_overwrite AS {};
         PREPARE edit_log AS {};",
        storage::CURRENT_SQL.as_str(),
        storage::UPDATE_SQL,
        log::RECORD_BODY_MUTATION_SQL,
    ))
    .execute(&mut *tx)
    .await
    .unwrap();
    let (org, channel, target, actor) = (f.org, f.channel, uuid(&root["id"]), f.actor);
    for mode in ["force_custom_plan", "force_generic_plan"] {
        sqlx::query("SELECT set_config('plan_cache_mode',$1,true)")
            .bind(mode)
            .execute(&mut *tx)
            .await
            .unwrap();
        for (statement, sql) in [
            (
                "current",
                format!("edit_current('{org}','{channel}','{target}')"),
            ),
            (
                "overwrite",
                format!("edit_overwrite('{org}','{channel}','{target}','new body',5002,1)"),
            ),
            (
                "log",
                format!(
                    "edit_log('{org}','{channel}',5002,'edit','{target}','{actor}','{}')",
                    Uuid::new_v4()
                ),
            ),
        ] {
            let plan: Value = sqlx::query_scalar(&format!("EXPLAIN (FORMAT JSON) EXECUTE {sql}"))
                .persistent(false)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            let nodes = nodes(&plan[0]["Plan"]);
            if statement == "log" {
                assert_eq!(nodes[0]["Operation"], "Insert");
                assert_eq!(nodes[0]["Relation Name"], "channel_log");
                assert_eq!(nodes[1]["Node Type"], "Result");
                println!("{mode} {statement}: Insert over Result");
                continue;
            }
            let scan = nodes
                .iter()
                .find(|node| node["Relation Name"] == "messages" && node["Index Cond"].is_string())
                .unwrap_or_else(|| panic!("{mode} {statement}: {plan}"));
            let condition = scan["Index Cond"].as_str().unwrap();
            assert!(
                condition.contains("organization_id") && condition.contains("id ="),
                "{plan}"
            );
            assert_eq!(scan["Plan Rows"], 1);
            assert!(
                !nodes
                    .iter()
                    .any(|node| node["Relation Name"] == "messages"
                        && node["Node Type"] == "Seq Scan"),
                "{plan}"
            );
            println!(
                "{mode} {statement}: {} {} rows={}",
                scan["Index Name"], scan["Index Cond"], scan["Plan Rows"]
            );
        }
    }
    tx.rollback().await.unwrap();
}
