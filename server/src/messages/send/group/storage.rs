//! Set statements for ordinary Channel Sends.

use std::sync::LazyLock;

use sqlx::PgConnection;
use uuid::Uuid;

use crate::{
    auth,
    database::InternalError,
    messages::{
        Mention, Message, message_from_row, row::MESSAGE_COLUMNS, search::extractor::Terms,
    },
};

use super::Scope;

pub(super) async fn probe(
    tx: &mut PgConnection,
    organization: Uuid,
    keys: &[(Uuid, Uuid, Option<Uuid>)],
) -> Result<Vec<(Uuid, bool)>, sqlx::Error> {
    static SQL: LazyLock<String> = LazyLock::new(|| {
        format!(
            "SELECT generation.history_generation, m.id IS NOT NULL \
         FROM unnest($2::uuid[], $3::uuid[], $4::uuid[]) WITH ORDINALITY AS k(sender, client_id, supplied, ordinal) \
         CROSS JOIN ({}) generation \
         LEFT JOIN messages m ON m.organization_id=$1 AND m.sender=k.sender AND m.client_message_id=k.client_id \
           AND (k.supplied IS NULL OR k.supplied=generation.history_generation) \
         ORDER BY k.ordinal",
            auth::organizations::GENERATION_SQL,
        )
    });
    sqlx::query_as(&SQL)
        .bind(organization)
        .bind(keys.iter().map(|key| key.0).collect::<Vec<_>>())
        .bind(keys.iter().map(|key| key.1).collect::<Vec<_>>())
        .bind(keys.iter().map(|key| key.2).collect::<Vec<_>>())
        .fetch_all(tx)
        .await
}

pub(super) async fn allocate(
    tx: &mut PgConnection,
    (organization, channel): Scope,
    count: i64,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "INSERT INTO channel_message_sequences (organization_id, channel_id, seq) VALUES ($1,$2,$3) \
         ON CONFLICT (organization_id, channel_id) DO UPDATE SET seq = channel_message_sequences.seq + $3 \
         RETURNING seq",
    )
    .bind(organization)
    .bind(channel)
    .bind(count)
    .fetch_one(tx)
    .await
}

pub(super) struct Fresh<'a> {
    pub id: Uuid,
    pub seq: i64,
    pub sender: Uuid,
    pub client: Uuid,
    pub body: &'a str,
    pub terms: &'a Terms,
    pub targets: &'a [Uuid],
}

pub(super) async fn insert_messages(
    tx: &mut PgConnection,
    (organization, channel): Scope,
    generation: Uuid,
    fresh: &[Fresh<'_>],
) -> Result<Vec<Message>, sqlx::Error> {
    static SQL: LazyLock<String> = LazyLock::new(|| {
        format!(
            "WITH inserted AS (\
         INSERT INTO messages (organization_id,id,channel_id,seq,sender,client_message_id,body) \
         SELECT $1,id,$2,seq,sender,client_id,body \
         FROM unnest($4::uuid[],$5::bigint[],$6::uuid[],$7::uuid[],$8::text[]) \
              AS input(id,seq,sender,client_id,body) ORDER BY input.seq \
         ON CONFLICT (organization_id,sender,client_message_id) DO NOTHING \
         RETURNING {}) \
         SELECT inserted.*, '[]'::text AS mentions, $3::uuid AS history_generation FROM inserted ORDER BY seq",
            MESSAGE_COLUMNS.as_str(),
        )
    });
    sqlx::query(&SQL)
        .bind(organization)
        .bind(channel)
        .bind(generation)
        .bind(fresh.iter().map(|row| row.id).collect::<Vec<_>>())
        .bind(fresh.iter().map(|row| row.seq).collect::<Vec<_>>())
        .bind(fresh.iter().map(|row| row.sender).collect::<Vec<_>>())
        .bind(fresh.iter().map(|row| row.client).collect::<Vec<_>>())
        .bind(fresh.iter().map(|row| row.body).collect::<Vec<_>>())
        .try_map(|row| message_from_row(&row))
        .fetch_all(tx)
        .await
}

pub(super) async fn insert_search(
    tx: &mut PgConnection,
    (organization, channel): Scope,
    fresh: &[Fresh<'_>],
) -> Result<(), InternalError> {
    let count: usize = fresh.iter().map(|row| row.terms.iter().len()).sum();
    if count == 0 {
        return Ok(());
    }
    let mut ids = Vec::with_capacity(fresh.len());
    let mut starts = Vec::with_capacity(fresh.len());
    let mut ends = Vec::with_capacity(fresh.len());
    let mut terms = Vec::with_capacity(count);
    for row in fresh {
        let input = row.terms.iter();
        if input.len() != 0 {
            ids.push(row.id);
            starts.push(terms.len() as i32 + 1);
            terms.extend(input);
            ends.push(terms.len() as i32);
        }
    }
    let expected = count as u64;
    let inserted = sqlx::query(
        "INSERT INTO message_search_terms (organization_id,channel_id,term,created_at,message_id)
         SELECT m.organization_id,m.channel_id,terms.term,m.created_at,m.id
         FROM unnest($3::uuid[],$4::int[],$5::int[]) AS input(id,first_term,last_term)
         JOIN messages m ON m.organization_id=$1 AND m.channel_id=$2 AND m.id=input.id
         CROSS JOIN LATERAL unnest(($6::text[])[input.first_term:input.last_term]) AS terms(term)",
    )
    .bind(organization)
    .bind(channel)
    .bind(ids)
    .bind(starts)
    .bind(ends)
    .bind(terms)
    .execute(tx)
    .await?
    .rows_affected();
    if inserted != expected {
        return Err(InternalError::Invariant);
    }
    Ok(())
}

pub(super) async fn insert_mentions(
    tx: &mut PgConnection,
    (organization, channel): Scope,
    fresh: &[Fresh<'_>],
) -> Result<(), InternalError> {
    let (messages, targets): (Vec<_>, Vec<_>) = fresh
        .iter()
        .flat_map(|row| row.targets.iter().map(|&target| (row.id, target)))
        .unzip();
    if targets.is_empty() {
        return Ok(());
    }
    let inserted = sqlx::query(
        "INSERT INTO message_mentions (organization_id,channel_id,message_id,member_id) \
         SELECT $1,$2,message_id,member_id FROM unnest($3::uuid[],$4::uuid[]) AS edges(message_id,member_id)",
    )
    .bind(organization)
    .bind(channel)
    .bind(messages)
    .bind(&targets)
    .execute(tx)
    .await?
    .rows_affected();
    if inserted != targets.len() as u64 {
        return Err(InternalError::Invariant);
    }
    Ok(())
}

pub(super) async fn mention_names(
    tx: &mut PgConnection,
    organization: Uuid,
    fresh: &[Fresh<'_>],
    messages: &mut [Message],
) -> Result<(), InternalError> {
    let mut targets: Vec<_> = fresh
        .iter()
        .flat_map(|row| row.targets.iter().copied())
        .collect();
    if targets.is_empty() {
        return Ok(());
    }
    targets.sort_unstable();
    targets.dedup();
    let identities = auth::member_queries::display_identities(tx, organization, &targets).await?;
    if identities.len() != targets.len() {
        return Err(InternalError::Invariant);
    }
    for (row, message) in fresh.iter().zip(messages) {
        message.mentions = Some(
            identities
                .iter()
                .filter(|identity| row.targets.contains(&identity.id))
                .map(|identity| Mention {
                    member_id: identity.id,
                    name: identity.name.clone(),
                })
                .collect(),
        );
    }
    Ok(())
}
