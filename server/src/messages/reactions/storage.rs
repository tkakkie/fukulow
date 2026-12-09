use fukulow_api::ReactionCount;
use sqlx::{PgConnection, types::Json};
use uuid::Uuid;

use super::read::receipt_counts_sql;
use super::write::Reaction;
use crate::{
    auth::organizations::GENERATION_SQL, channels, database::InternalError, messages::MessageError,
};

#[derive(sqlx::FromRow)]
pub(super) struct Snapshot {
    // None means the captured Membership is no longer current. Some(false)
    // means the Channel is inaccessible. Locked reads already authorized it.
    visible: Option<bool>,
    pub(super) archived: Option<bool>,
    pub(super) generation: Uuid,
    pub(super) observed_seq: i64,
    pub(super) version: Option<i64>,
    pub(super) deleted: Option<bool>,
    pub(super) reactions: Json<Vec<ReactionCount>>,
    pub(super) own: Vec<String>,
}

impl Snapshot {
    pub(super) async fn read(
        tx: &mut PgConnection,
        request: &Reaction,
        locked: bool,
    ) -> Result<Self, MessageError> {
        let access = if locked {
            "SELECT $3::bigint IS NOT NULL AS current, false AS archived".to_owned()
        } else {
            format!(
                "SELECT true AS current, a.archived FROM ({}) a",
                channels::visible_archive_sql()
            )
        };
        let sql = format!(
            "SELECT CASE WHEN a.current THEN a.archived IS NOT NULL END AS visible, a.archived, \
               ({GENERATION_SQL}) AS generation, COALESCE(s.seq, 0) AS observed_seq, \
               m.reactions_version AS version, m.deleted, \
               CASE WHEN NOT m.deleted AND m.reactions_version > 0 THEN {counts} ELSE '[]'::jsonb END AS reactions, \
               ARRAY(SELECT emoji FROM message_reactions WHERE NOT m.deleted AND m.reactions_version > 0 \
                 AND organization_id=$1 AND message_id=m.id AND member_id=$2 ORDER BY emoji COLLATE \"C\") AS own \
             FROM (SELECT 1) cfg LEFT JOIN ({access}) a ON true \
             LEFT JOIN channel_message_sequences s ON a.archived IS NOT NULL AND s.organization_id=$1 AND s.channel_id=$4 \
             LEFT JOIN messages m ON a.archived IS NOT NULL AND m.organization_id=$1 AND m.channel_id=$4 AND m.id=$5",
            counts = receipt_counts_sql("m.id"),
        );
        let snapshot: Self = sqlx::query_as(&sql)
            .bind(request.organization)
            .bind(request.member.0)
            .bind(request.member.1)
            .bind(request.channel)
            .bind(request.message)
            .fetch_one(tx)
            .await?;
        crate::messages::check_visibility(snapshot.visible)?;
        if snapshot.version.is_none() {
            return Err(MessageError::NotFound);
        }
        if request
            .input
            .history_generation
            .is_some_and(|old| old != snapshot.generation)
        {
            return Err(MessageError::HistoryGenerationChanged);
        }
        Ok(snapshot)
    }
}

pub(super) async fn target_deleted(
    tx: &mut PgConnection,
    organization: Uuid,
    channel: Uuid,
    message: Uuid,
) -> Result<bool, MessageError> {
    sqlx::query_scalar(
        "SELECT deleted FROM messages WHERE organization_id=$1 AND channel_id=$2 AND id=$3",
    )
    .bind(organization)
    .bind(channel)
    .bind(message)
    .fetch_optional(tx)
    .await?
    .ok_or(MessageError::NotFound)
}

pub(super) async fn reactor_ids(
    tx: &mut PgConnection,
    organization: Uuid,
    message: Uuid,
    emoji: &str,
    cursor: Option<Uuid>,
    limit: i64,
) -> Result<Vec<Uuid>, sqlx::Error> {
    let bound = if cursor.is_some() { ">" } else { ">=" };
    let sql = format!(
        "SELECT member_id FROM message_reactions \
         WHERE organization_id=$1 AND message_id=$2 AND emoji=$3 AND member_id{bound}$4 \
         ORDER BY member_id LIMIT $5"
    );
    sqlx::query_scalar(&sql)
        .bind(organization)
        .bind(message)
        .bind(emoji)
        .bind(cursor.unwrap_or(Uuid::nil()))
        .bind(limit)
        .fetch_all(tx)
        .await
}

/// Returns the maintained count for the changed emoji, including zero when removed.
pub(super) async fn apply(tx: &mut PgConnection, request: &Reaction) -> Result<i64, InternalError> {
    let sql = if request.input.present {
        "WITH changed AS (INSERT INTO message_reactions (organization_id,message_id,member_id,emoji) \
             VALUES ($1,$2,$3,$4) RETURNING organization_id,message_id,emoji) \
         INSERT INTO message_reaction_counts AS counts (organization_id,message_id,emoji,count) \
         SELECT organization_id,message_id,emoji,1 FROM changed \
         ON CONFLICT (organization_id,message_id,emoji) DO UPDATE SET count=counts.count+1 \
         RETURNING count"
    } else {
        "WITH changed AS (DELETE FROM message_reactions WHERE organization_id=$1 AND message_id=$2 \
             AND member_id=$3 AND emoji=$4 RETURNING organization_id,message_id,emoji), \
         reduced AS (UPDATE message_reaction_counts c SET count=c.count-1 FROM changed r \
             WHERE c.organization_id=$1 AND c.message_id=r.message_id AND c.emoji=r.emoji AND c.count>1 \
             RETURNING c.count), \
         removed AS (DELETE FROM message_reaction_counts c USING changed r \
             WHERE c.organization_id=$1 AND c.message_id=r.message_id AND c.emoji=r.emoji AND c.count=1 \
             RETURNING 0::bigint AS count) SELECT count FROM reduced UNION ALL SELECT count FROM removed"
    };
    sqlx::query_scalar(sql)
        .bind(request.organization)
        .bind(request.message)
        .bind(request.member.0)
        .bind(&request.input.emoji)
        .fetch_optional(tx)
        .await?
        .ok_or(InternalError::Invariant)
}
