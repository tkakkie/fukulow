use std::collections::HashMap;

use fukulow_api::{Message, ReactionCount};
use sqlx::{PgConnection, Row, postgres::PgRow};
use uuid::Uuid;

use crate::messages::row::message_from_row;

// Replay supplies one target per distinct Message. A Create can reuse that
// aggregate or probe its own key if the Reaction positions lie outside the page.
pub(in crate::messages) fn replay_counts_sql(message: &str) -> String {
    format!(
        "(
        SELECT COALESCE(jsonb_agg(jsonb_build_object('emoji', emoji, 'count', count)
            ORDER BY emoji COLLATE \"C\"), '[]'::jsonb)
        FROM (SELECT emoji, count FROM message_reaction_counts
              WHERE organization_id=$1 AND message_id={message} OFFSET 0) counts
    )"
    )
}

pub(in crate::messages) fn message_with_version(row: &PgRow) -> Result<Message, sqlx::Error> {
    let mut message = message_from_row(row)?;
    if !message.deleted {
        message.reactions_version = Some(row.try_get("reactions_version")?);
    }
    Ok(message)
}

/// The caller has already authorized this page in the same read snapshot.
pub(in crate::messages) async fn hydrate<'a>(
    tx: &mut PgConnection,
    organization: Uuid,
    member: Uuid,
    messages: impl Iterator<Item = &'a mut Message>,
) -> Result<(), sqlx::Error> {
    let messages: Vec<_> = messages.filter(|message| !message.deleted).collect();
    let mut ids: Vec<_> = messages
        .iter()
        .filter(|message| message.reactions_version.is_some_and(|version| version > 0))
        .map(|message| message.id)
        .collect();
    ids.sort_unstable();
    ids.dedup();
    let mut aggregates = HashMap::<Uuid, Vec<ReactionCount>>::new();
    let mut own = HashMap::<Uuid, Vec<String>>::new();
    if !ids.is_empty() {
        let rows = sqlx::query_as::<_, (Uuid, String, Option<i64>)>(
            "SELECT page.id, r.emoji, r.count FROM unnest($3::uuid[]) page(id) \
             CROSS JOIN LATERAL (\
                 (SELECT emoji, count FROM message_reaction_counts \
                  WHERE organization_id=$1 AND message_id=page.id OFFSET 0) \
                 UNION ALL \
                 (SELECT emoji, NULL::bigint FROM message_reactions \
                  WHERE organization_id=$1 AND message_id=page.id AND member_id=$2 OFFSET 0) \
             ) r ORDER BY page.id, r.emoji COLLATE \"C\"",
        )
        .bind(organization)
        .bind(member)
        .bind(&ids)
        .fetch_all(tx)
        .await?;
        for (id, emoji, count) in rows {
            if let Some(count) = count {
                aggregates
                    .entry(id)
                    .or_default()
                    .push(ReactionCount { emoji, count });
            } else {
                own.entry(id).or_default().push(emoji);
            }
        }
    }
    for message in messages {
        message.reactions = Some(aggregates.get(&message.id).cloned().unwrap_or_default());
        message.my_reactions = Some(own.get(&message.id).cloned().unwrap_or_default());
    }
    Ok(())
}
