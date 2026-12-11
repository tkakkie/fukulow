/// The Attachment read snapshot correlates this projection with its Organization,
/// Channel and bound Message id before serving bytes.
pub(crate) const LIVE_MESSAGES_SQL: &str =
    "SELECT id, channel_id FROM public.messages WHERE organization_id=$1 AND NOT deleted";

pub(crate) async fn lock_live(
    conn: &mut sqlx::PgConnection,
    org: uuid::Uuid,
    channel: uuid::Uuid,
    message: uuid::Uuid,
) -> Result<bool, sqlx::Error> {
    // Delete updates a non-key column, so FOR KEY SHARE would let it pass.
    Ok(sqlx::query_scalar::<_, bool>(
        "SELECT true FROM public.messages
         WHERE organization_id=$1 AND channel_id=$2 AND id=$3 AND NOT deleted FOR SHARE",
    )
    .bind(org)
    .bind(channel)
    .bind(message)
    .fetch_optional(conn)
    .await?
    .is_some())
}

#[cfg(test)]
pub(crate) async fn insert_for_test(
    pool: &sqlx::PgPool,
    org: uuid::Uuid,
    channel: uuid::Uuid,
    sender: uuid::Uuid,
    seq: i64,
) -> uuid::Uuid {
    sqlx::query_scalar(
        "INSERT INTO public.messages (organization_id, id, channel_id, seq, sender, client_message_id, body)
         VALUES ($1, gen_random_uuid(), $2, $3, $4, gen_random_uuid(), 'Test') RETURNING id",
    )
    .bind(org)
    .bind(channel)
    .bind(seq)
    .bind(sender)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[cfg(test)]
pub(crate) async fn delete_for_test<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    org: uuid::Uuid,
    message: uuid::Uuid,
) {
    sqlx::query("UPDATE public.messages SET deleted=true WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(message)
        .execute(executor)
        .await
        .unwrap();
}
