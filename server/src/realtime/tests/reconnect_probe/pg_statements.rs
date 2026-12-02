use super::super::PgPool;
use serde_json::{Value, json};
use sqlx::{Connection, PgConnection};
use std::collections::BTreeMap;

type Key = (i64, i64, bool);
type Row = (i64, i64, bool, String, i64, f64);

pub(super) struct Capture {
    connection: PgConnection,
    before: BTreeMap<Key, (i64, f64)>,
    info: (i64, Option<String>),
    track: String,
}

impl Capture {
    pub(super) async fn start(admin: &PgPool) -> Self {
        let mut connection = PgConnection::connect_with(&admin.connect_options())
            .await
            .expect("connect pg_stat_statements observer");
        let track = sqlx::query_scalar("SHOW pg_stat_statements.track")
            .fetch_one(&mut connection)
            .await
            .expect("preload pg_stat_statements on disposable PostgreSQL");
        assert!(
            track == "top" || track == "all",
            "pg_stat_statements tracking is disabled"
        );
        sqlx::query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements")
            .execute(&mut connection)
            .await
            .expect("create pg_stat_statements in the disposable test database");
        sqlx::query("SET pg_stat_statements.track = 'none'")
            .execute(&mut connection)
            .await
            .expect("exclude the observer's statements");
        let info = info(&mut connection).await;
        let before = rows(&mut connection)
            .await
            .into_iter()
            .map(|(user, id, top, _, calls, total)| ((user, id, top), (calls, total)))
            .collect();
        Self {
            connection,
            before,
            info,
            track,
        }
    }

    pub(super) async fn finish(mut self, successes: usize) -> Value {
        let rows = rows(&mut self.connection).await;
        if self.info != info(&mut self.connection).await {
            return json!({"invalid": true, "reason": "pg_stat_statements reset or entries evicted"});
        }
        let mut statements: Vec<_> = rows
            .into_iter()
            .filter_map(|(user, id, top, query, calls, total)| {
                let (old_calls, old_total) = self
                    .before
                    .get(&(user, id, top))
                    .copied()
                    .unwrap_or_default();
                let calls = calls - old_calls;
                let execution_ms = total - old_total;
                (calls > 0).then(|| json!({
                "user_oid": user,
                "query_id": id.to_string(),
                "top_level": top,
                "query": query,
                "calls": calls,
                "calls_per_subscribe": (successes != 0).then(|| calls as f64 / successes as f64),
                "mean_exec_ms": execution_ms / calls as f64,
            }))
            })
            .collect();
        statements.sort_by(|a, b| b["calls"].as_i64().cmp(&a["calls"].as_i64()));
        json!({
            "invalid": false,
            "track": self.track,
            "successful_subscribes": successes,
            "statements": statements,
        })
    }
}

async fn rows(connection: &mut PgConnection) -> Vec<Row> {
    sqlx::query_as(
        "SELECT userid::bigint, queryid, toplevel, query, calls, total_exec_time
         FROM pg_stat_statements
         WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())",
    )
    .fetch_all(connection)
    .await
    .expect("read pg_stat_statements for the disposable test database")
}

async fn info(connection: &mut PgConnection) -> (i64, Option<String>) {
    sqlx::query_as("SELECT dealloc, stats_reset::text FROM pg_stat_statements_info")
        .fetch_one(connection)
        .await
        .expect("read pg_stat_statements reset and eviction counters")
}
