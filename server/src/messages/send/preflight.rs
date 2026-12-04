use uuid::Uuid;

use super::receipt::committed_in;
use crate::{
    database::ScopedCheckout,
    messages::{Message, MessageError, SendMessageRequest, guards::reject_dm_topics},
};

pub(super) async fn acquire(pool: &sqlx::PgPool) -> Result<ScopedCheckout, MessageError> {
    ScopedCheckout::acquire_send_preflight(pool)
        .await
        .map_err(|error| match error {
            sqlx::Error::PoolTimedOut => MessageError::SendAdmissionUnavailable,
            error => error.into(),
        })
}

pub(super) async fn check(
    mut checkout: ScopedCheckout,
    organization: Uuid,
    sender: (Uuid, i64),
    channel: Uuid,
    input: &SendMessageRequest,
) -> Result<Option<Message>, MessageError> {
    checkout
        .read_only(organization, async |tx| {
            let canonical = committed_in(tx, organization, sender, channel, input).await?;
            if canonical.is_none() && input.topic_name.is_some() {
                reject_dm_topics(tx, organization, channel).await?;
            }
            Ok(canonical)
        })
        .await
}
