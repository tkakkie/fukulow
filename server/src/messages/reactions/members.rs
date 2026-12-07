use serde::Serialize;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{ReactionEmojiSet, storage};
use crate::{
    auth::{
        Auth,
        members::{DisplayIdentity, display_identities},
    },
    database::{self, InternalError},
    messages::{MessageError, require_visible},
};

const PAGE_SIZE: usize = 50;
const LOOKAHEAD_LIMIT: i64 = (PAGE_SIZE + 1) as i64;

#[derive(Serialize, ToSchema)]
pub(super) struct ReactorPage {
    /// Member display identities, including deactivated Members.
    #[schema(max_items = 50)]
    members: Vec<DisplayIdentity>,
    /// Null when this page exhausts the list.
    #[schema(required = true)]
    next_cursor: Option<Uuid>,
}

pub(super) async fn page(
    pool: &PgPool,
    auth: &Auth,
    channel: Uuid,
    message: Uuid,
    emoji: &str,
    cursor: Option<Uuid>,
) -> Result<ReactorPage, MessageError> {
    let org = auth.identity.organization.organization_id;
    let member = (auth.identity.member.id, auth.membership_revision);
    database::organization_read_only(pool, org, async |tx| {
        require_visible(&mut *tx, org, member, channel).await?;
        if storage::target_deleted(tx, org, channel, message).await? {
            return Err(MessageError::MessageDeleted);
        }
        ReactionEmojiSet::require(emoji)?;

        let mut ids =
            storage::reactor_ids(tx, org, message, emoji, cursor, LOOKAHEAD_LIMIT).await?;
        let next_cursor = (ids.len() > PAGE_SIZE).then(|| {
            ids.truncate(PAGE_SIZE);
            ids[PAGE_SIZE - 1]
        });
        let members = display_identities(tx, org, &ids).await?;
        if members.len() != ids.len() {
            return Err(InternalError::Invariant.into());
        }
        Ok(ReactorPage {
            members,
            next_cursor,
        })
    })
    .await
}
