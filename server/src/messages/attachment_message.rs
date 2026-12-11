/// The Attachment read snapshot correlates this projection with its Organization,
/// Channel and bound Message id before serving bytes.
pub(crate) const LIVE_MESSAGES_SQL: &str =
    "SELECT id, channel_id FROM public.messages WHERE organization_id=$1 AND NOT deleted";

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
pub(crate) async fn delete_for_test(pool: &sqlx::PgPool, org: uuid::Uuid, message: uuid::Uuid) {
    sqlx::query("UPDATE public.messages SET deleted=true WHERE organization_id=$1 AND id=$2")
        .bind(org)
        .bind(message)
        .execute(pool)
        .await
        .unwrap();
}
