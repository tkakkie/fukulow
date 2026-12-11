use super::*;
use crate::test_support::Gates;
use sqlx::{PgConnection, Postgres, Transaction};

mod denials;
mod gc;
mod oracle;
mod page_plans;
mod plans;
mod races;

pub(super) static GATES: Gates<(Uuid, &'static str)> = Gates::new();

struct Shared {
    app: Router,
    runtime: PgPool,
    org: Uuid,
    channel: Uuid,
    owner: Uuid,
    sender: String,
    viewer: Uuid,
    reader: String,
    cohort: Vec<Uuid>,
}

impl Shared {
    async fn private(pool: &PgPool, newly_eligible: i32) -> Self {
        let (app, org, owner, channel, sender) = fixture(pool).await;
        roles::role(pool, org, owner, "owner").await;
        roles::grant(pool, org, channel, owner).await;
        let viewer = Uuid::new_v4();
        let reader = member(pool, org, viewer).await;
        let runtime = crate::test_app_pool(pool.clone()).await;
        let mut change = scoped(&runtime, org).await;
        visibility(&mut change, org, channel, false).await;
        change.commit().await.unwrap();

        let cohort = seed_members(pool, org, newly_eligible - 1).await;
        Self {
            app,
            runtime,
            org,
            channel,
            owner,
            sender,
            viewer,
            reader,
            cohort,
        }
    }

    async fn set_visibility(&self, public: bool) {
        let mut tx = scoped(&self.runtime, self.org).await;
        visibility(&mut tx, self.org, self.channel, public).await;
        tx.commit().await.unwrap();
    }

    async fn post(&self, topic: Option<&str>) -> Value {
        post(&self.app, &self.sender, self.channel, topic).await
    }

    async fn reader_post(&self, topic: Option<&str>) -> Value {
        post(&self.app, &self.reader, self.channel, topic).await
    }

    async fn mark(&self, topic: Option<&Value>, sequence: i64) -> Value {
        mark(
            &self.app,
            &self.reader,
            self.channel,
            topic.map(|m| m["topic_id"].as_str().unwrap()),
            sequence,
        )
        .await
    }

    async fn pointer(&self, pool: &PgPool, member: Uuid) -> Option<(i64, Uuid, bool)> {
        sqlx::query_as(
            "SELECT initial_seq,snapshot_id,snapshot_has_own FROM channel_read_positions
             WHERE (organization_id,channel_id,member_id)=($1,$2,$3) AND snapshot_id IS NOT NULL",
        )
        .bind(self.org)
        .bind(self.channel)
        .bind(member)
        .fetch_optional(pool)
        .await
        .unwrap()
    }

    async fn list(&self) -> Value {
        let rows = channels(&self.app, &self.reader).await;
        rows["channels"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == json!(self.channel))
            .cloned()
            .unwrap_or(Value::Null)
    }

    async fn counts_check(&self, pool: &PgPool) {
        let rows: Vec<Value> =
            sqlx::query_scalar("SELECT to_jsonb(d) FROM message_counts_check($1) d")
                .bind(self.org)
                .fetch_all(pool)
                .await
                .unwrap();
        assert!(rows.is_empty(), "{rows:?}");
    }
}

async fn seed_members(pool: &PgPool, org: Uuid, n: i32) -> Vec<Uuid> {
    sqlx::query_scalar(
        "WITH new_accounts AS (
            INSERT INTO accounts (id,email,password_hash)
            SELECT gen_random_uuid(), gen_random_uuid()::text || '@example.com','unused' FROM generate_series(1,$2)
            RETURNING id
        )
        INSERT INTO users (organization_id,id,account_id,name,role)
        SELECT $1,id,id,'Cohort','member' FROM new_accounts RETURNING id",
    )
    .bind(org)
    .bind(n)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn switch(pool: &PgPool, org: Uuid, enabled: bool) {
    let sql = if enabled {
        "INSERT INTO unread_snapshot_enabled VALUES ($1)"
    } else {
        "DELETE FROM unread_snapshot_enabled WHERE organization_id=$1"
    };
    sqlx::query(sql).bind(org).execute(pool).await.unwrap();
}

async fn scoped(pool: &PgPool, org: Uuid) -> Transaction<'static, Postgres> {
    let mut tx = pool.begin().await.unwrap();
    crate::database::set_organization(&mut tx, org)
        .await
        .unwrap();
    tx
}

async fn visibility(tx: &mut PgConnection, org: Uuid, channel: Uuid, public: bool) {
    sqlx::query("UPDATE channels SET visibility=$3 WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(channel)
        .bind(if public { "public" } else { "private" })
        .execute(tx)
        .await
        .unwrap();
}

async fn physical<'e>(tx: impl sqlx::PgExecutor<'e>, org: Uuid) -> Value {
    sqlx::query_scalar(
        "SELECT jsonb_build_array(
            (SELECT jsonb_agg(to_jsonb(p) ORDER BY channel_id,member_id)
                FROM channel_read_positions p WHERE organization_id=$1),
            (SELECT jsonb_agg(to_jsonb(p) ORDER BY channel_id,member_id,topic_id)
                FROM topic_read_positions p WHERE organization_id=$1),
            (SELECT jsonb_agg(to_jsonb(s) ORDER BY channel_id,frontier,snapshot_id)
                FROM unread_snapshots s WHERE organization_id=$1),
            (SELECT jsonb_agg(to_jsonb(t) ORDER BY channel_id,frontier,snapshot_id,topic_id)
                FROM unread_snapshot_totals t WHERE organization_id=$1),
            (SELECT jsonb_agg(to_jsonb(a) ORDER BY channel_id,frontier,snapshot_id,topic_id,member_id)
                FROM unread_snapshot_own a WHERE organization_id=$1))",
    )
    .bind(org)
    .fetch_one(tx)
    .await
    .unwrap()
}

pub(crate) async fn enable_snapshot_fixture(pool: &PgPool, org: Uuid) {
    seed_members(pool, org, 99).await;
    switch(pool, org, true).await;
}

pub(crate) async fn set_snapshot_visibility(pool: &PgPool, org: Uuid, channel: Uuid, public: bool) {
    let mut tx = scoped(pool, org).await;
    visibility(&mut tx, org, channel, public).await;
    tx.commit().await.unwrap();
}

pub(crate) fn pause_snapshot_mark(
    member: Uuid,
    phase: &'static str,
) -> std::sync::Arc<crate::test_support::Gate> {
    GATES.register((member, phase))
}
