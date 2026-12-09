use super::{channel, member, organization};
use crate::messages::{REPLAY_PAGE_SIZE, log};
use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

#[fukulow_test::test]
async fn replay_hydration_work_is_bounded_by_page_positions(pool: PgPool) {
    let org = organization(&pool).await;
    let sender = Uuid::new_v4();
    member(&pool, org, sender).await;
    // At this size the Message PK and the Channel-scoped index have the same
    // B-tree depth. Exercise replay on both sides of the Channel UUID ordering.
    let channels = [
        (Uuid::from_u128(1), 32_000_i64),
        (Uuid::from_u128(2), 8_000),
    ];
    for (id, size) in channels {
        channel(&pool, org, id, sender, false).await;
        sqlx::query(
            "INSERT INTO messages (organization_id, channel_id, sender, id, seq, client_message_id, body) \
             SELECT $1, $2, $3, md5($2::uuid::text || ':' || n)::uuid, 2*n-1, gen_random_uuid(), 'plan' \
             FROM generate_series(1, $4::bigint) n",
        )
        .bind(org)
        .bind(id)
        .bind(sender)
        .bind(size)
        .execute(&pool)
        .await
        .unwrap();
    }
    // Interleave equally large creation and mutation ranges to exercise both indexes.
    sqlx::query(
        "INSERT INTO channel_log (organization_id, channel_id, event_seq, kind, message_id, sender, operation_id, destination_topic_id)
         SELECT organization_id, channel_id, seq+1, 'move', id, sender, gen_random_uuid(), gen_random_uuid()
         FROM messages WHERE organization_id=$1",
    )
    .bind(org)
    .execute(&pool)
    .await
    .unwrap();
    // Every Message carries a Mention, so an Organization-wide Mention scan
    // shows up as rows beyond the page in either plan mode.
    sqlx::query(
        "INSERT INTO message_mentions (organization_id, channel_id, message_id, member_id) \
         SELECT organization_id, channel_id, id, sender FROM messages WHERE organization_id = $1",
    )
    .bind(org)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("ANALYZE messages, channel_log, channels, users, message_mentions")
        .execute(&pool)
        .await
        .unwrap();

    let app = crate::test_app_pool(pool.clone()).await;
    let authorized = crate::database::organization_statement_sql(&log::authorized_page_sql());
    let gap = crate::database::organization_statement_sql(&log::replay_page_sql());
    let mut failures = Vec::new();
    for kind in ["move", "edit/delete", "reaction", "overlap", "sparse"] {
        if kind == "edit/delete" {
            sqlx::query("UPDATE channel_log SET kind=CASE WHEN event_seq % 3 = 1 THEN 'delete' ELSE 'edit' END, destination_topic_id=NULL WHERE organization_id=$1")
                .bind(org).execute(&pool).await.unwrap();
            sqlx::query(
                "UPDATE messages SET version=seq+1, deleted=(seq % 3 = 0) WHERE organization_id=$1",
            )
            .bind(org)
            .execute(&pool)
            .await
            .unwrap();
        }
        if kind == "reaction" {
            sqlx::query("UPDATE channel_log SET kind='reaction', destination_topic_id=NULL, emoji='👍', present=true WHERE organization_id=$1")
                .bind(org).execute(&pool).await.unwrap();
            sqlx::query("UPDATE messages SET reactions_version=seq+1 WHERE organization_id=$1")
                .bind(org)
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query("INSERT INTO message_reaction_counts (organization_id,message_id,emoji,count) SELECT $1,id,'👍',CASE WHEN seq % 4 = 1 THEN 200 ELSE 20000 END FROM messages WHERE organization_id=$1")
                .bind(org).execute(&pool).await.unwrap();
            sqlx::query("ANALYZE messages, channel_log, message_reaction_counts")
                .execute(&pool)
                .await
                .unwrap();
        }
        if kind == "overlap" {
            // Keep dense-Reaction statistics while most Create summaries now
            // need the fallback and only a few Reaction positions remain.
            sqlx::query("UPDATE channel_log SET kind='move', destination_topic_id=gen_random_uuid(), emoji=NULL, present=NULL WHERE organization_id=$1 AND event_seq % 16 <> 0")
                .bind(org).execute(&pool).await.unwrap();
        }
        if kind == "sparse" {
            sqlx::query("UPDATE messages SET reactions_version=0 WHERE organization_id=$1 AND (seq+1) % 16 <> 0")
                .bind(org).execute(&pool).await.unwrap();
            sqlx::query("DELETE FROM message_reaction_counts c USING messages m WHERE c.organization_id=$1 AND m.organization_id=c.organization_id AND m.id=c.message_id AND m.reactions_version=0")
                .bind(org).execute(&pool).await.unwrap();
            sqlx::query("ANALYZE messages, channel_log, message_reaction_counts")
                .execute(&pool)
                .await
                .unwrap();
        }
        for (id, size) in channels {
            let tip = 2 * size;
            for (depth, after) in [("deep", tip / 2), ("recent", tip - 60)] {
                for mode in ["force_generic_plan", "force_custom_plan"] {
                    for (path, sql, limit) in [
                        ("HTTP default", &authorized, REPLAY_PAGE_SIZE + 1),
                        ("HTTP maximum", &authorized, 201),
                        ("subscribe", &authorized, REPLAY_PAGE_SIZE),
                        ("gap", &gap, REPLAY_PAGE_SIZE),
                    ] {
                        let scope = if path == "gap" {
                            format!("'{org}','{id}'")
                        } else {
                            format!("'{org}','{sender}',0,'{id}'")
                        };
                        let plan = explain_replay(
                            &app,
                            mode,
                            sql,
                            &format!("{scope},{after},{tip},{limit}"),
                        )
                        .await;
                        let case = format!("{tip} positions {depth} {mode} {path} {kind}");
                        check_page_work(&plan[0]["Plan"], &case, limit, kind, &mut failures);
                    }
                }
            }
        }
    }
    app.close().await;
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

pub(super) async fn explain_replay(app: &PgPool, mode: &str, sql: &str, args: &str) -> Value {
    let mut conn = app.acquire().await.unwrap();
    let context: (bool, bool, bool, bool, bool, bool, bool, bool) = sqlx::query_as(
        "SELECT rolsuper, rolbypassrls, row_security_active('messages'), \
                row_security_active('channel_log'), row_security_active('message_mentions'), \
                row_security_active('users'), row_security_active('message_reaction_counts'), \
                current_setting('fukulow.organization_id', true) IS NULL \
         FROM pg_roles WHERE rolname = current_user",
    )
    .fetch_one(&mut *conn)
    .await
    .unwrap();
    assert_eq!(context, (false, false, true, true, true, true, true, true));
    sqlx::raw_sql(&format!("SET jit=off; SET plan_cache_mode={mode}"))
        .execute(&mut *conn)
        .await
        .unwrap();
    sqlx::raw_sql(&format!("PREPARE replay_page AS {sql} ORDER BY event_seq"))
        .execute(&mut *conn)
        .await
        .unwrap();
    let plan = sqlx::query_scalar(&format!(
        "EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF, FORMAT JSON) EXECUTE replay_page({args})"
    ))
    .fetch_one(&mut *conn)
    .await
    .unwrap();
    let cached: (i64, i64) = sqlx::query_as(
        "SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE name='replay_page'",
    )
    .fetch_one(&mut *conn)
    .await
    .unwrap();
    assert_eq!(
        cached,
        if mode == "force_generic_plan" {
            (1, 0)
        } else {
            (0, 1)
        }
    );
    // Closing the backend keeps the GUC completely absent for the next plan.
    conn.close().await.unwrap();
    plan
}

pub(super) fn relation_nodes<'a>(node: &'a Value, relation: &str, nodes: &mut Vec<&'a Value>) {
    if node["Relation Name"] == relation {
        nodes.push(node);
    }
    for child in node["Plans"].as_array().into_iter().flatten() {
        relation_nodes(child, relation, nodes);
    }
}

fn check_page_work(root: &Value, case: &str, limit: i64, kind: &str, failures: &mut Vec<String>) {
    check_reaction_attachment(root, case, failures);
    let mut log = Vec::new();
    let mut messages = Vec::new();
    let mut mentions = Vec::new();
    relation_nodes(root, "channel_log", &mut log);
    relation_nodes(root, "messages", &mut messages);
    relation_nodes(root, "message_mentions", &mut mentions);
    let (mutation, messages): (Vec<_>, Vec<_>) = messages
        .into_iter()
        .partition(|node| node["Alias"] == "mutation_message");
    let [mutation] = mutation.as_slice() else {
        failures.push(format!(
            "{case}: missing correlated Edit/Delete lookup: {root}"
        ));
        return;
    };
    let mutation_loops = mutation["Actual Loops"].as_i64().unwrap();
    let mutation_key = mutation["Index Cond"].as_str().unwrap_or_default();
    if !["organization_id = ", "(id = "]
        .iter()
        .all(|key| mutation_key.contains(key))
        || mutation["Rows Removed by Filter"].as_f64().unwrap_or(0.0) != 0.0
        || mutation["Actual Rows"].as_f64().unwrap() > 1.0
        || (kind == "edit/delete" && !(1..=(limit + 1) / 2).contains(&mutation_loops))
        || (kind != "edit/delete" && mutation_loops != 0)
    {
        failures.push(format!(
            "{case}: unexpected Edit/Delete probe work: {mutation}"
        ));
    }
    if mentions.is_empty() {
        failures.push(format!("{case}: expected a message_mentions scan: {root}"));
    }
    for node in mentions {
        let read = node["Actual Rows"].as_f64().unwrap() * node["Actual Loops"].as_f64().unwrap();
        if node["Node Type"] == "Seq Scan" || read > limit as f64 {
            failures.push(format!(
                "{case}: Mention reads not bounded by the page ({} reading {read} rows)",
                node["Node Type"]
            ));
        }
    }
    let (reaction_state, others): (Vec<_>, Vec<_>) = messages.into_iter().partition(|node| {
        node["Index Cond"]
            .as_str()
            .is_some_and(|condition| condition.contains("(id = "))
    });
    let ([log], [first, second], [reaction_state]) =
        (log.as_slice(), others.as_slice(), reaction_state.as_slice())
    else {
        failures.push(format!(
            "{case}: expected two range scans plus bounded Message and Reaction hydration: {root}"
        ));
        return;
    };
    let index = |node: &Value| node["Index Cond"].as_str().unwrap_or_default().to_owned();
    let mut counts = Vec::new();
    let mut reactors = Vec::new();
    relation_nodes(root, "message_reaction_counts", &mut counts);
    relation_nodes(root, "message_reactions", &mut reactors);
    if !reactors.is_empty() {
        failures.push(format!(
            "{case}: replay must never visit reactors: {reactors:?}"
        ));
    }
    let state_loops = reaction_state["Actual Loops"].as_i64().unwrap();
    let (batch, fallback): (Vec<_>, Vec<_>) = counts
        .iter()
        .copied()
        .partition(|node| node["Alias"] == "batch_counts");
    let ([batch], [fallback]) = (batch.as_slice(), fallback.as_slice()) else {
        failures.push(format!(
            "{case}: expected batch and fallback count scans: {counts:?}"
        ));
        return;
    };
    let batch_loops = batch["Actual Loops"].as_i64().unwrap();
    let fallback_loops = fallback["Actual Loops"].as_i64().unwrap();
    // The scan's loop count excludes rows skipped by the one-time filter. In the
    // dense Reaction fixture, only a trailing Create can lack its paired Reaction.
    if kind == "reaction" && fallback_loops > 1 {
        failures.push(format!(
            "{case}: expected at most one Create fallback count scan, got {fallback_loops}: {fallback}"
        ));
    }
    let batch_index = if batch["Node Type"] == "Bitmap Heap Scan" {
        index(&batch["Plans"][0])
    } else {
        index(batch)
    };
    if ["organization_id = ", "(id = "]
        .iter()
        .any(|key| !index(reaction_state).contains(key))
        || !batch_index.contains("organization_id = ")
        || !batch_index.contains("message_id = ANY")
        || !index(fallback).contains("organization_id = ")
        || !index(fallback).contains("message_id = ")
        || counts.iter().any(|node| {
            node["Rows Removed by Filter"].as_f64().unwrap_or(0.0) != 0.0
                || node["Rows Removed by Index Recheck"]
                    .as_f64()
                    .unwrap_or(0.0)
                    != 0.0
        })
        || batch_loops > 1
        || batch["Actual Rows"].as_f64().unwrap() > (state_loops * 20) as f64
        || fallback["Actual Rows"].as_f64().unwrap() > 20.0
        || state_loops + fallback_loops > limit
        || (matches!(kind, "reaction" | "overlap" | "sparse") && state_loops == 0)
        || (kind == "overlap" && fallback_loops == 0)
        || (matches!(kind, "move" | "edit/delete") && (state_loops != 0 || fallback_loops != 0))
    {
        failures.push(format!(
            "{case}: unbounded/missing Reaction probes: {reaction_state}, {counts:?}"
        ));
    }
    let (create, state) = if index(first).contains("seq > ") {
        (first, second)
    } else {
        (second, first)
    };
    for (node, key, index_name) in [
        (log, "event_seq", "channel_log_pkey"),
        (create, "seq", "messages_organization_id_channel_id_seq_key"),
    ] {
        let condition = index(node);
        if !["organization_id = ", "channel_id = "]
            .iter()
            .all(|key| condition.contains(key))
            || !condition.contains(&format!("{key} > "))
            || !condition.contains(&format!("{key} <= "))
            || node["Index Name"] != index_name
            || node["Actual Loops"] != 1
            || node["Actual Rows"]
                .as_f64()
                .is_none_or(|rows| rows == 0.0 || rows > (limit + 1) as f64)
        {
            failures.push(format!("{case}: unbounded position read for {key}: {node}"));
        }
    }

    let state_index = index(state);
    let rows = state["Actual Rows"].as_f64().unwrap();
    let loops = state["Actual Loops"].as_f64().unwrap();
    // The root includes child buffers, so summing all nodes would double-count.
    let buffers =
        root["Shared Hit Blocks"].as_i64().unwrap() + root["Shared Read Blocks"].as_i64().unwrap();
    let temp_read = root["Temp Read Blocks"].as_i64().unwrap();
    let temp_write = root["Temp Written Blocks"].as_i64().unwrap();
    let buffer_cap = 32 * limit;
    let checks = [
        (
            ["organization_id", "channel_id", "seq"]
                .iter()
                .all(|column| state_index.contains(&format!("({column} = "))),
            format!("missing Message key columns in hydration Index Cond: {state_index}"),
        ),
        (
            rows <= 1.0 && loops <= limit as f64,
            format!("Message hydration read {rows} rows in {loops} loops for {limit} positions"),
        ),
        (
            buffers < buffer_cap,
            format!("shared buffers {buffers} reach or exceed {buffer_cap}"),
        ),
        (
            temp_read == 0 && temp_write == 0,
            format!("temp blocks read/written {temp_read}/{temp_write}"),
        ),
    ];
    failures.extend(
        checks
            .into_iter()
            .filter(|(passed, _)| !passed)
            .map(|(_, detail)| format!("{case}: {detail}")),
    );
}

fn check_reaction_attachment(node: &Value, case: &str, failures: &mut Vec<String>) {
    let cte = node["CTE Name"].as_str().unwrap_or_default();
    if matches!(cte, "reaction_states" | "reaction_counts")
        && node["Actual Loops"].as_i64().is_some_and(|loops| loops > 1)
    {
        failures.push(format!("{case}: repeated scan of {cte}: {node}"));
    }
    for child in node["Plans"].as_array().into_iter().flatten() {
        check_reaction_attachment(child, case, failures);
    }
}

#[fukulow_test::test]
async fn authorized_page_plans_generically_without_leaking_the_setting(pool: PgPool) {
    let org = organization(&pool).await;
    let (sender, outsider) = (Uuid::new_v4(), Uuid::new_v4());
    member(&pool, org, sender).await;
    member(&pool, org, outsider).await;
    let (public, private) = (Uuid::new_v4(), Uuid::new_v4());
    channel(&pool, org, public, sender, false).await;
    channel(&pool, org, private, sender, true).await;
    for id in [public, private] {
        sqlx::query(
            "INSERT INTO messages (organization_id, channel_id, sender, id, seq, client_message_id, body) \
             SELECT $1, $2, $3, gen_random_uuid(), n, gen_random_uuid(), 'plan' FROM generate_series(1, 3) n",
        )
        .bind(org).bind(id).bind(sender).execute(&pool).await.unwrap();
    }
    let app = crate::test_app_pool(pool.clone()).await;
    // One connection, so every check below observes the page's own backend.
    let single = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_with((*app.connect_options()).clone())
        .await
        .unwrap();
    for _ in 0..3 {
        let page = crate::messages::authorized_replay_page(&single, org, (sender, 0), public, 0, 3)
            .await
            .unwrap();
        assert_eq!(
            page.iter().map(|event| event.seq).collect::<Vec<_>>(),
            [1, 2, 3]
        );
    }
    // A private Channel non-member is still denied; the denial also ends the setting.
    assert!(matches!(
        crate::messages::authorized_replay_page(&single, org, (outsider, 0), private, 0, 3).await,
        Err(crate::messages::MessageError::NotFound)
    ));
    let mut conn = single.acquire().await.unwrap();
    let state: (String, String, bool) = sqlx::query_as(
        "SELECT current_setting('plan_cache_mode'), current_setting('transaction_read_only'), \
                current_setting('fukulow.organization_id', true) IS NULL \
                OR current_setting('fukulow.organization_id', true) = ''",
    )
    .fetch_one(&mut *conn)
    .await
    .unwrap();
    assert_eq!(state, ("auto".into(), "off".into(), true));
    // Exact text bound as a parameter, so this unprepared query cannot match itself.
    let page = format!(
        "{} ORDER BY event_seq",
        crate::database::organization_statement_sql(&log::authorized_page_sql())
    );
    let plans: Vec<(i64, i64)> = sqlx::query_as(
        "SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE statement = $1",
    )
    .bind(&page)
    .persistent(false)
    .fetch_all(&mut *conn)
    .await
    .unwrap();
    assert_eq!(plans, vec![(4, 0)]);
    drop(conn);
    single.close().await;
    app.close().await;
}

// The page shares one snapshot for authorization and data, taken when it
// executes. Parse is its own round trip on a statement-cache miss, so a removal
// committed after Parse and before execution must still deny.
#[fukulow_test::test]
async fn authorized_page_denies_a_removal_committed_between_parse_and_execution(pool: PgPool) {
    let org = organization(&pool).await;
    let (sender, reader) = (Uuid::new_v4(), Uuid::new_v4());
    member(&pool, org, sender).await;
    member(&pool, org, reader).await;
    let private = Uuid::new_v4();
    channel(&pool, org, private, sender, true).await;
    sqlx::query(
        "INSERT INTO messages (organization_id, channel_id, sender, id, seq, client_message_id, body) \
         SELECT $1, $2, $3, gen_random_uuid(), n, gen_random_uuid(), 'parse' FROM generate_series(1, 3) n",
    )
    .bind(org).bind(private).bind(sender).execute(&pool).await.unwrap();
    let grant = async || {
        sqlx::query("INSERT INTO channel_members (organization_id, channel_id, member_id) VALUES ($1, $2, $3)")
            .bind(org).bind(private).bind(reader).execute(&pool).await.unwrap();
    };
    let app = crate::test_app_pool(pool.clone()).await;
    let page = format!(
        "{} ORDER BY event_seq",
        crate::database::organization_statement_sql(&log::authorized_page_sql())
    );
    let read = async |single: &PgPool| {
        crate::messages::authorized_replay_page(single, org, (reader, 0), private, 0, 3).await
    };
    use crate::database::tests::interrupted::paused_after_parse;
    // Positive controls: a grant committed in the window authorizes, and an
    // unchanged grant still authorizes after the pause.
    let granted = paused_after_parse(&app, &page, read, grant).await.unwrap();
    assert_eq!(
        granted.iter().map(|event| event.seq).collect::<Vec<_>>(),
        [1, 2, 3]
    );
    let unchanged = paused_after_parse(&app, &page, read, async || {})
        .await
        .unwrap();
    assert_eq!(unchanged.len(), 3);
    let removed = paused_after_parse(&app, &page, read, async || {
        sqlx::query("DELETE FROM channel_members WHERE organization_id=$1 AND channel_id=$2 AND member_id=$3")
            .bind(org).bind(private).bind(reader).execute(&pool).await.unwrap();
    })
    .await;
    assert!(
        matches!(removed, Err(crate::messages::MessageError::NotFound)),
        "{removed:?}"
    );
    app.close().await;
}
