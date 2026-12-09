pub(crate) mod handlers;

pub use handlers::list_channel_events;

use super::{
    Message, MessageError, REPLAY_PAGE_SIZE, check_visibility, mentions, message_from_row,
    row::REPLAY_MESSAGE_COLUMNS,
};
use sqlx::{PgConnection, PgPool, Row, postgres::PgRow};
use uuid::Uuid;

use fukulow_api::{MessageMoveEvent, MessageReactionEvent, MessageStateKind, ServerEvent};

#[derive(Clone, Debug, serde::Serialize)]
#[serde(transparent)]
pub(crate) struct ChannelEvent {
    #[serde(skip)]
    pub seq: i64,
    #[serde(skip)]
    pub channel_id: Uuid,
    pub(super) payload: Payload,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(untagged)]
pub(super) enum Payload {
    State(MessageState),
    Move(MessageMoveEvent),
    Reaction(MessageReactionEvent),
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(transparent)]
pub(super) struct MessageState {
    #[serde(skip)]
    pub kind: MessageStateKind,
    pub message: Message,
}

impl ChannelEvent {
    pub fn create(message: Message) -> Self {
        Self::message_state(message.created_seq, MessageStateKind::Create, message)
    }

    pub(super) fn message_state(seq: i64, kind: MessageStateKind, message: Message) -> Self {
        Self {
            seq,
            channel_id: message.channel_id,
            payload: Payload::State(MessageState { kind, message }),
        }
    }

    pub(super) fn moved(event: MessageMoveEvent) -> Self {
        Self {
            seq: event.seq,
            channel_id: event.channel_id,
            payload: Payload::Move(event),
        }
    }

    pub(super) fn reaction(event: MessageReactionEvent) -> Self {
        Self {
            seq: event.seq,
            channel_id: event.channel_id,
            payload: Payload::Reaction(event),
        }
    }

    pub(crate) fn into_wire(self) -> ServerEvent {
        match self.payload {
            Payload::State(MessageState { kind, message }) => ServerEvent::Message {
                seq: self.seq,
                kind,
                message,
            },
            Payload::Move(event) => ServerEvent::Move(event),
            Payload::Reaction(event) => ServerEvent::Reaction(event),
        }
    }

    #[cfg(test)]
    pub(crate) fn message(&self) -> &Message {
        let Payload::State(MessageState {
            kind: MessageStateKind::Create,
            message,
        }) = &self.payload
        else {
            panic!("expected a Create event");
        };
        message
    }
}

impl From<Message> for ChannelEvent {
    fn from(value: Message) -> Self {
        Self::create(value)
    }
}

pub(super) async fn allocate(
    tx: &mut PgConnection,
    organization: Uuid,
    channel: Uuid,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "INSERT INTO channel_message_sequences (organization_id, channel_id, seq) VALUES ($1, $2, 1) \
         ON CONFLICT (organization_id, channel_id) DO UPDATE SET seq = channel_message_sequences.seq + 1 \
         RETURNING seq",
    ).bind(organization).bind(channel).fetch_one(tx).await
}

// The exclusive Channel barrier makes this candidate stable until the mutation
// commits. Claim the operation key before writing the counter.
pub(super) async fn next_mutation_position(
    tx: &mut PgConnection,
    organization: Uuid,
    channel: Uuid,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT seq + 1 FROM channel_message_sequences WHERE organization_id=$1 AND channel_id=$2",
    )
    .bind(organization)
    .bind(channel)
    .fetch_one(tx)
    .await
}

pub(super) async fn record_move(
    tx: &mut PgConnection,
    organization: Uuid,
    actor: Uuid,
    event: &MessageMoveEvent,
) -> Result<(), crate::database::InternalError> {
    sqlx::query(
        "INSERT INTO channel_log (organization_id, channel_id, event_seq, kind, message_id, sender, operation_id, source_topic_id, destination_topic_id) \
         VALUES ($1, $2, $3, 'move', $4, $5, $6, $7, $8)",
    )
    .bind(organization).bind(event.channel_id).bind(event.seq)
    .bind(event.root_id).bind(actor).bind(event.operation_id)
    .bind(event.source_topic_id).bind(event.destination_topic_id)
    .execute(&mut *tx).await?;
    advance_mutation(tx, organization, event.channel_id, event.seq).await
}

pub(super) const RECORD_BODY_MUTATION_SQL: &str = "INSERT INTO channel_log (organization_id, channel_id, event_seq, kind, message_id, sender, operation_id) \
         VALUES ($1, $2, $3, $4, $5, $6, $7)";

pub(super) async fn record_body_mutation(
    tx: &mut PgConnection,
    organization: Uuid,
    operation: &super::receipts::Operation,
    seq: i64,
) -> Result<(), crate::database::InternalError> {
    sqlx::query(RECORD_BODY_MUTATION_SQL)
        .bind(organization)
        .bind(operation.channel)
        .bind(seq)
        .bind(operation.kind.as_str())
        .bind(operation.target)
        .bind(operation.actor)
        .bind(operation.operation_id)
        .execute(&mut *tx)
        .await?;
    advance_mutation(tx, organization, operation.channel, seq).await
}

async fn advance_mutation(
    tx: &mut PgConnection,
    organization: Uuid,
    channel: Uuid,
    seq: i64,
) -> Result<(), crate::database::InternalError> {
    let advanced = sqlx::query(
        "UPDATE channel_message_sequences SET seq=$3, mutation_seq=$3 \
         WHERE organization_id=$1 AND channel_id=$2 AND seq=$3-1",
    )
    .bind(organization)
    .bind(channel)
    .bind(seq)
    .execute(tx)
    .await?
    .rows_affected();
    if advanced != 1 {
        return Err(crate::database::InternalError::Invariant);
    }
    Ok(())
}

pub(super) async fn record_reaction(
    tx: &mut PgConnection,
    organization: Uuid,
    event: &MessageReactionEvent,
) -> Result<(), crate::database::InternalError> {
    let advanced: bool = sqlx::query_scalar(
        "WITH counter AS (UPDATE channel_message_sequences SET seq=$3 \
             WHERE organization_id=$1 AND channel_id=$2 AND seq=$3-1 RETURNING seq), \
         version AS (UPDATE messages SET reactions_version=counter.seq FROM counter \
             WHERE organization_id=$1 AND channel_id=$2 AND id=$4 AND NOT deleted RETURNING id), \
         logged AS (INSERT INTO channel_log \
             (organization_id,channel_id,event_seq,kind,message_id,sender,operation_id,emoji,present) \
             SELECT $1,$2,$3,'reaction',id,$5,$6,$7,$8 FROM version RETURNING event_seq) \
         SELECT EXISTS (SELECT 1 FROM logged)",
    )
    .bind(organization)
    .bind(event.channel_id)
    .bind(event.seq)
    .bind(event.message_id)
    .bind(event.actor_member_id)
    .bind(event.operation_id)
    .bind(&event.emoji)
    .bind(event.present)
    .fetch_one(tx)
    .await?;
    if !advanced {
        return Err(crate::database::InternalError::Invariant);
    }
    Ok(())
}

// Merge bounded position scans before hydrating current Message state. Read
// one extra key so a duplicate at the page boundary cannot escape validation.
// OFFSET 0 keeps the state lookup correlated under generic RLS plans (#515).
// Each state comes from a Reaction on this scoped log_page and joins at least
// that position by log Message id. FULL JOIN prevents rescans of the states
// and preserves log positions with missing state for hydration to reject.
fn page_sql(channel: usize, authorized: bool) -> String {
    let (after, through, limit) = (channel + 1, channel + 2, channel + 3);
    let access = if authorized { "AND access.visible" } else { "" };
    format!(
        r#"WITH candidates AS (
            (SELECT organization_id, channel_id, seq AS event_seq, 'create'::text AS kind,
                NULL::uuid AS message_id, NULL::uuid AS source_topic_id,
                NULL::uuid AS destination_topic_id, NULL::uuid AS operation_id,
                NULL::uuid AS actor_member_id, NULL::text AS emoji, NULL::boolean AS present
             FROM messages
             WHERE organization_id=$1 AND channel_id=${channel} AND seq>${after} AND seq<=${through} {access}
             ORDER BY seq LIMIT (${limit}+1))
            UNION ALL
            (SELECT organization_id, channel_id, event_seq, kind, message_id,
                source_topic_id, destination_topic_id, operation_id, sender, emoji, present
             FROM channel_log
             WHERE organization_id=$1 AND channel_id=${channel} AND event_seq>${after} AND event_seq<=${through} {access}
             ORDER BY event_seq LIMIT (${limit}+1))
            ORDER BY event_seq LIMIT (${limit}+1)
        ), log_page AS MATERIALIZED (
            SELECT *, lead(event_seq) OVER (ORDER BY event_seq) = event_seq AS duplicate
            FROM candidates ORDER BY event_seq LIMIT ${limit}
        ), targets AS MATERIALIZED (
            SELECT DISTINCT message_id AS id, channel_id FROM log_page WHERE kind='reaction'
        ), reaction_counts AS MATERIALIZED (
            {reaction_counts}
        ), reaction_states AS MATERIALIZED (
            SELECT t.id, m.reactions_version, m.deleted,
                CASE WHEN summary.message_id IS NULL THEN ARRAY[]::text[] ELSE summary.emojis END AS emojis,
                CASE WHEN summary.message_id IS NULL THEN ARRAY[]::bigint[] ELSE summary.counts END AS counts
            FROM targets t
            -- Targets are unique by id in this single Channel. Counts group only
            -- those ids, so FULL JOIN keeps exactly one row per target and rules out nested loops.
            FULL JOIN reaction_counts summary ON summary.message_id=t.id
            CROSS JOIN LATERAL (
                SELECT reactions_version, deleted FROM messages
                WHERE organization_id=$1 AND id=t.id AND channel_id=t.channel_id OFFSET 0
            ) m
        )
        SELECT l.event_seq,l.duplicate,l.kind,l.message_id,l.source_topic_id,l.destination_topic_id,l.operation_id,
            l.actor_member_id,l.emoji,l.present,l.channel_id AS log_channel_id,
            m.reactions_version AS state_reactions_version,{message_columns},
            s.reactions_version AS current_reactions_version, s.deleted AS reaction_deleted,
            CASE WHEN l.kind='reaction' OR s.id IS NOT NULL THEN s.emojis
                 WHEN m.reactions_version > 0 AND NOT m.deleted
                 THEN COALESCE(fallback.emojis, ARRAY[]::text[]) END AS reaction_emojis,
            CASE WHEN l.kind='reaction' OR s.id IS NOT NULL THEN s.counts
                 WHEN m.reactions_version > 0 AND NOT m.deleted
                 THEN COALESCE(fallback.counts, ARRAY[]::bigint[]) END AS reaction_counts
        FROM log_page l LEFT JOIN LATERAL (
            SELECT * FROM messages
            WHERE organization_id=l.organization_id AND channel_id=l.channel_id AND seq=l.event_seq AND l.kind='create'
            UNION ALL
            SELECT * FROM messages mutation_message
            WHERE organization_id=l.organization_id AND channel_id=l.channel_id AND id=l.message_id
                AND l.kind IN ('edit','delete')
            OFFSET 0
        ) m ON true
        FULL JOIN reaction_states s ON s.id=CASE WHEN l.kind='reaction' THEN l.message_id ELSE m.id END
        CROSS JOIN LATERAL ({state_counts}) fallback
        ORDER BY l.event_seq"#,
        message_columns = REPLAY_MESSAGE_COLUMNS.as_str(),
        reaction_counts = super::reactions::read::replay_count_batch_sql(),
        state_counts = super::reactions::read::replay_count_fallback_sql(),
    )
}

pub(super) fn hydrate(
    rows: Vec<PgRow>,
    mut after: i64,
    through: i64,
    limit: i64,
) -> Result<Vec<ChannelEvent>, crate::database::InternalError> {
    let last_expected = after.max(through.min(after.saturating_add(limit)));
    let mut messages = Vec::with_capacity(rows.len());
    let only = rows.len() == 1;
    for row in rows {
        let Some(position) = row.try_get::<Option<i64>, _>("event_seq")? else {
            if only {
                continue; // Authorized empty page's LEFT JOIN sentinel.
            }
            return Err(crate::database::InternalError::Invariant);
        };
        if after.checked_add(1) != Some(position)
            || row.try_get::<Option<bool>, _>("duplicate")? == Some(true)
        {
            return Err(crate::database::InternalError::Invariant);
        }
        let event = match row.try_get::<&str, _>("kind")? {
            "create" => hydrate_message(&row, position, MessageStateKind::Create)?,
            "edit" => hydrate_message(&row, position, MessageStateKind::Edit)?,
            "delete" => hydrate_message(&row, position, MessageStateKind::Delete)?,
            "move" => ChannelEvent::moved(MessageMoveEvent {
                event_type: fukulow_api::MessageEventType::Message,
                kind: fukulow_api::MoveEventKind::Move,
                history_generation: row.try_get("history_generation")?,
                channel_id: row.try_get("log_channel_id")?,
                seq: position,
                version: position,
                root_id: row.try_get("message_id")?,
                source_topic_id: row.try_get("source_topic_id")?,
                destination_topic_id: row.try_get("destination_topic_id")?,
                operation_id: row.try_get("operation_id")?,
            }),
            "reaction" => hydrate_reaction(&row, position)?,
            _ => return Err(crate::database::InternalError::Invariant),
        };
        messages.push(event);
        after = position;
    }
    if after != last_expected {
        return Err(crate::database::InternalError::Invariant);
    }
    Ok(messages)
}

fn hydrate_message(
    row: &PgRow,
    position: i64,
    kind: MessageStateKind,
) -> Result<ChannelEvent, crate::database::InternalError> {
    let seq: Option<i64> = row.try_get("seq")?;
    let valid = match kind {
        MessageStateKind::Create => seq == Some(position),
        MessageStateKind::Edit | MessageStateKind::Delete => {
            seq.is_some_and(|seq| seq < position)
                && row.try_get::<i64, _>("version")? >= position
                && (!matches!(kind, MessageStateKind::Delete)
                    || row.try_get::<bool, _>("deleted")?)
        }
    };
    if !valid {
        return Err(crate::database::InternalError::Invariant);
    }
    let mut message = message_from_row(row)?;
    if !message.deleted {
        let version = row.try_get("state_reactions_version")?;
        if version > 0 {
            message.reactions_version = Some(version);
            message.reactions = Some(super::reactions::read::replay_counts_from_row(row)?);
        }
    }
    Ok(ChannelEvent::message_state(position, kind, message))
}

fn hydrate_reaction(
    row: &PgRow,
    position: i64,
) -> Result<ChannelEvent, crate::database::InternalError> {
    let reactions_version = row.try_get("current_reactions_version")?;
    if reactions_version < position {
        return Err(crate::database::InternalError::Invariant);
    }
    let deleted = row.try_get("reaction_deleted")?;
    let event = MessageReactionEvent {
        event_type: fukulow_api::MessageEventType::Message,
        kind: fukulow_api::ReactionEventKind::Reaction,
        history_generation: row.try_get("history_generation")?,
        channel_id: row.try_get("log_channel_id")?,
        seq: position,
        message_id: row.try_get("message_id")?,
        actor_member_id: row.try_get("actor_member_id")?,
        emoji: row.try_get("emoji")?,
        present: row.try_get("present")?,
        operation_id: row.try_get("operation_id")?,
        reactions_version,
        deleted,
        reactions: if deleted {
            None
        } else {
            Some(super::reactions::read::replay_counts_from_row(row)?)
        },
    };
    Ok(ChannelEvent::reaction(event))
}

pub(super) fn replay_page_sql() -> String {
    mentions::page_sql(&page_sql(2, false), "p.event_seq")
}

pub(super) fn authorized_page_sql() -> String {
    let sql = format!(
        "WITH access AS MATERIALIZED (SELECT ({}) AS visible) \
         SELECT access.visible,m.* FROM access LEFT JOIN LATERAL ({}) m ON true ORDER BY m.event_seq",
        crate::channels::member_visibility_sql(false),
        page_sql(4, true)
    );
    mentions::page_sql(&sql, "p.event_seq")
}

pub(crate) async fn replay_page(
    pool: &PgPool,
    organization: Uuid,
    channel: Uuid,
    after: i64,
    through: i64,
) -> Result<Vec<ChannelEvent>, crate::database::InternalError> {
    let sql = replay_page_sql();
    let rows = crate::database::organization_statement(
        pool,
        &sql,
        async |tx: &mut PgConnection, sql: &str| {
            let sql = format!("{sql} ORDER BY event_seq");
            sqlx::query(&sql)
                .bind(organization)
                .bind(channel)
                .bind(after)
                .bind(through)
                .bind(REPLAY_PAGE_SIZE)
                .fetch_all(tx)
                .await
        },
    )
    .await?;
    hydrate(rows, after, through, REPLAY_PAGE_SIZE)
}

// Authorization, log coverage and current state share one snapshot per page.
pub(crate) async fn authorized_replay_page(
    pool: &PgPool,
    organization: Uuid,
    member: (Uuid, i64),
    channel: Uuid,
    after: i64,
    through: i64,
) -> Result<Vec<ChannelEvent>, MessageError> {
    authorized_page(
        pool,
        organization,
        member,
        channel,
        (after, through),
        REPLAY_PAGE_SIZE,
        None,
    )
    .await
    .map(|(_, events)| events)
}

async fn authorized_page(
    pool: &PgPool,
    organization: Uuid,
    member: (Uuid, i64),
    channel: Uuid,
    bounds: (i64, i64),
    limit: i64,
    generation: Option<Uuid>,
) -> Result<(Uuid, Vec<ChannelEvent>), MessageError> {
    let (after, through) = bounds;
    let sql = authorized_page_sql();
    // PostgreSQL's cost model always picks a custom plan here, and re-planning
    // took about twice the execution time (#515). The generic plan keeps the
    // bounded shape checked in tests/replay_plans.rs.
    let rows = crate::database::generic_plan::organization_statement_generic(
        pool,
        &sql,
        async |tx: &mut PgConnection, sql: &str| {
            let sql = format!("{sql} ORDER BY event_seq");
            sqlx::query(&sql)
                .bind(organization)
                .bind(member.0)
                .bind(member.1)
                .bind(channel)
                .bind(after)
                .bind(through)
                .bind(limit)
                .fetch_all(tx)
                .await
        },
    )
    .await?;
    check_visibility(
        rows.first()
            .ok_or(crate::database::InternalError::Invariant)?
            .try_get::<Option<bool>, _>("visible")?,
    )?;
    let history_generation: Uuid = rows
        .first()
        .ok_or(crate::database::InternalError::Invariant)?
        .try_get("history_generation")?;
    if generation.is_some_and(|old| old != history_generation) {
        return Err(MessageError::HistoryGenerationChanged);
    }
    Ok((history_generation, hydrate(rows, after, through, limit)?))
}

#[cfg(test)]
pub(crate) async fn inject_missing_message(
    pool: &PgPool,
    organization: Uuid,
    channel: Uuid,
    seq: i64,
) {
    // Keep the trigger bypass inside the corruption fixture's transaction.
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("ALTER TABLE messages DISABLE TRIGGER messages_forbid_delete")
        .execute(&mut *tx)
        .await
        .unwrap();
    let removed = sqlx::query(
        "DELETE FROM messages WHERE organization_id = $1 AND channel_id = $2 AND seq = $3",
    )
    .bind(organization)
    .bind(channel)
    .bind(seq)
    .execute(&mut *tx)
    .await
    .unwrap();
    assert_eq!(removed.rows_affected(), 1);
    sqlx::query("ALTER TABLE messages ENABLE TRIGGER messages_forbid_delete")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}
