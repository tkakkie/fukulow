use super::*;
use crate::messages::{mentions, replies, search::delete_terms, topics};

fn scans<'a>(node: &'a Value, relation: &str, output: &mut Vec<&'a Value>) {
    if node["Relation Name"] == relation && node["Actual Loops"].as_u64().unwrap_or(0) != 0 {
        output.push(node);
    }
    if let Some(children) = node["Plans"].as_array() {
        for child in children {
            scans(child, relation, output);
        }
    }
}

async fn plan(tx: &mut sqlx::PgConnection, execute: &str, relation: &str) -> Value {
    let plan: Value = sqlx::query_scalar(&format!(
        "EXPLAIN (ANALYZE, TIMING OFF, SUMMARY OFF, FORMAT JSON) {execute}"
    ))
    .fetch_one(tx)
    .await
    .unwrap();
    let mut nodes = Vec::new();
    scans(&plan[0]["Plan"], relation, &mut nodes);
    assert!(!nodes.is_empty(), "{execute}: {plan}");
    for node in nodes {
        println!(
            "{execute}: {} {} rows={} filtered={}, loops={}",
            node["Node Type"],
            node["Index Name"],
            node["Actual Rows"],
            node["Rows Removed by Filter"].as_u64().unwrap_or(0),
            node["Actual Loops"]
        );
        assert_ne!(node["Node Type"], "Seq Scan", "{execute}: {node}");
    }
    plan
}

fn index<'a>(plan: &'a Value, name: &str) -> &'a Value {
    fn find<'a>(node: &'a Value, name: &str) -> Option<&'a Value> {
        if node["Index Name"] == name && node["Actual Loops"].as_u64().unwrap_or(0) > 0 {
            return Some(node);
        }
        node["Plans"]
            .as_array()?
            .iter()
            .find_map(|child| find(child, name))
    }
    find(&plan[0]["Plan"], name).unwrap_or_else(|| panic!("{name}: {plan}"))
}

#[fukulow_test::test]
async fn delete_read_plans_seek_live_main_and_topic_pages_and_scope_chain_skips(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let root = f.root().await;
    let root = uuid(&root["id"]);
    let topic_message = sent(
        &f.app,
        &f.token,
        f.channel,
        json!({"client_message_id":Uuid::new_v4(),"body":"live Topic","topic_name":"Plan"}),
    )
    .await;
    let topic = uuid(&topic_message["topic_id"]);
    // 10,000 tombstones in each of the main, Topic and single-chain ranges.
    sqlx::query("INSERT INTO messages (organization_id,id,channel_id,seq,sender,client_message_id,body,topic_id,reply_to_id,reply_root_id,deleted)
        SELECT $1,gen_random_uuid(),$2,n,$3,gen_random_uuid(),
            CASE WHEN n%10001=2 THEN 'live' ELSE '' END,
            CASE WHEN n BETWEEN 10004 AND 20004 THEN $4 END,
            CASE WHEN n>20004 THEN $5 END,
            CASE WHEN n>20004 THEN $5 END, n%10001<>2
        FROM generate_series(3,30005) n")
        .bind(f.org).bind(f.channel).bind(f.actor).bind(topic).bind(root).execute(&f.pool).await.unwrap();
    sqlx::query(
        "UPDATE topics SET last_seq=20004,message_count=2 WHERE organization_id=$1 AND id=$2",
    )
    .bind(f.org)
    .bind(topic)
    .execute(&f.pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE channel_message_sequences SET seq=30005 WHERE organization_id=$1 AND channel_id=$2",
    )
    .bind(f.org)
    .bind(f.channel)
    .execute(&f.pool)
    .await
    .unwrap();
    sqlx::query("ANALYZE messages,topics,message_mentions")
        .execute(&f.pool)
        .await
        .unwrap();

    let mut tx = f.state.pool.begin().await.unwrap();
    crate::database::set_organization(&mut tx, f.org)
        .await
        .unwrap();
    sqlx::raw_sql(&format!(
        "SET LOCAL jit=off;
         PREPARE main_after AS {};
         PREPARE main_before AS {};
         PREPARE topic_after AS {};
         PREPARE topic_before AS {};
         PREPARE chain_page AS {};
         PREPARE reply_counts AS {};
         PREPARE reply_parent AS {};",
        topics::projection::page_sql_in_direction(true),
        topics::projection::page_sql(),
        topics::history_page_sql(true),
        topics::history_page_sql(false),
        mentions::page_sql(replies::PAGE_SQL.as_str(), "p.seq"),
        replies::counts::COUNTS_SQL,
        replies::PARENT_LOCATION_SQL,
    ))
    .execute(&mut *tx)
    .await
    .unwrap();
    let (org, channel, actor) = (f.org, f.channel, f.actor);
    for mode in ["force_custom_plan", "force_generic_plan"] {
        println!("{mode}");
        sqlx::query(&format!("SET LOCAL plan_cache_mode={mode}"))
            .execute(&mut *tx)
            .await
            .unwrap();
        for (statement, w, boundary) in [("main_after", 10003, "1"), ("main_before", 10003, "NULL")]
        {
            let result = plan(&mut tx, &format!("EXECUTE {statement}('{org}','{actor}',0,'{channel}',{w},{boundary},3,false,NULL)"), "messages").await;
            assert!(
                index(&result, "messages_main_unread_covering")["Actual Rows"]
                    .as_f64()
                    .unwrap()
                    <= 3.0
            );
        }
        for (statement, cursor) in [("topic_after", 2), ("topic_before", 20003)] {
            let result = plan(
                &mut tx,
                &format!("EXECUTE {statement}('{org}','{channel}','{topic}',{cursor},3,30005)"),
                "messages",
            )
            .await;
            assert_eq!(
                index(&result, "messages_live_topic_seq")["Actual Rows"].as_f64(),
                Some(1.0)
            );
        }
        let args = format!("('{org}','{channel}','{root}',1,3,30005)");
        let result = plan(&mut tx, &format!("EXECUTE chain_page{args}"), "messages").await;
        let mut reads = Vec::new();
        scans(&result[0]["Plan"], "messages", &mut reads);
        let reply = reads
            .into_iter()
            .find(|node| {
                node["Filter"]
                    .as_str()
                    .is_some_and(|filter| filter.contains("deleted"))
            })
            .unwrap();
        let condition = reply["Index Cond"]
            .as_str()
            .or_else(|| reply["Recheck Cond"].as_str())
            .unwrap();
        for column in ["organization_id", "channel_id", "reply_root_id"] {
            assert!(condition.contains(column), "{condition}");
        }
        assert_eq!(reply["Actual Rows"].as_f64(), Some(1.0));
        assert_eq!(reply["Rows Removed by Filter"].as_f64(), Some(10_000.0));

        plan(
            &mut tx,
            &format!("EXECUTE reply_counts('{org}','{channel}',ARRAY['{root}'::uuid],30005)"),
            "messages",
        )
        .await;
        plan(
            &mut tx,
            &format!("EXECUTE reply_parent('{org}','{channel}','{root}')"),
            "messages",
        )
        .await;
    }
    tx.rollback().await.unwrap();
}

#[fukulow_test::test]
async fn delete_search_term_plan_probes_the_full_lookup_key_in_both_plan_modes(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let target = f.root().await;
    assert_term_plans(&f, &target).await;
    sqlx::query(
        "INSERT INTO messages (organization_id,id,channel_id,seq,sender,client_message_id,body)
        SELECT $1,gen_random_uuid(),$2,n,$3,gen_random_uuid(),'unrelated'
        FROM generate_series(2,10001) n",
    )
    .bind(f.org)
    .bind(f.channel)
    .bind(f.actor)
    .execute(&f.pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO message_search_terms (organization_id,channel_id,term,created_at,message_id)
        SELECT organization_id,channel_id,term,created_at,id FROM messages CROSS JOIN (VALUES ('ro'),('roo'),('oo')) v(term)
        WHERE organization_id=$1 AND seq>1")
        .bind(f.org).execute(&f.pool).await.unwrap();
    assert_term_plans(&f, &target).await;
}

async fn assert_term_plans(f: &Fixture, target: &Value) {
    sqlx::query("ANALYZE message_search_terms")
        .execute(&f.pool)
        .await
        .unwrap();
    let org = f.org;
    let channel = f.channel;
    let id = uuid(&target["id"]);
    let at = target["created_at"].as_str().unwrap();
    for mode in ["force_custom_plan", "force_generic_plan"] {
        println!("{mode}");
        let mut tx = f.state.pool.begin().await.unwrap();
        crate::database::set_organization(&mut tx, org)
            .await
            .unwrap();
        sqlx::raw_sql(&format!(
            "SET LOCAL jit=off; SET LOCAL plan_cache_mode={mode}; {}; PREPARE remove_terms AS {};",
            delete_terms::INDEX_PLAN_SQL,
            delete_terms::SQL
        ))
        .execute(&mut *tx)
        .await
        .unwrap();
        let result = plan(
            &mut tx,
            &format!(
                "EXECUTE remove_terms('{org}','{channel}','{at}','{id}',ARRAY['ro','roo','oo'])"
            ),
            "message_search_terms",
        )
        .await;
        let scan = index(&result, "message_search_terms_lookup");
        let condition = scan["Index Cond"].as_str().unwrap();
        for column in [
            "organization_id",
            "channel_id",
            "created_at",
            "message_id",
            "term",
        ] {
            assert!(condition.contains(column), "{condition}");
        }
        assert_eq!(scan["Actual Rows"].as_f64(), Some(3.0));
        sqlx::raw_sql("DEALLOCATE remove_terms")
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.rollback().await.unwrap();
    }
}
