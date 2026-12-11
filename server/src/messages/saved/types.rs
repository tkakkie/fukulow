use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{channels::ChannelKind, messages::Message};

#[derive(Serialize, ToSchema)]
pub(crate) struct SavedMessage {
    #[schema(format = DateTime)]
    pub(super) saved_at: String,
    pub(super) channel_kind: ChannelKind,
    /// Current Message state without Reactions. Its deleted field is always false.
    pub(super) message: Message,
}

#[derive(Serialize, ToSchema)]
pub(crate) struct SavedMessagePage {
    #[schema(max_items = 50)]
    pub(super) items: Vec<SavedMessage>,
    /// Null when there are no further visible items.
    #[schema(required = true)]
    pub(super) next_cursor: Option<String>,
    #[schema(minimum = 0, maximum = 1000)]
    pub(super) unavailable_count: i64,
}

#[derive(Serialize, ToSchema)]
pub(crate) struct SavedMessageIds {
    #[schema(max_items = 1000)]
    pub(super) message_ids: Vec<Uuid>,
    #[schema(minimum = 0, maximum = 1000)]
    pub(super) unavailable_count: i64,
}

#[derive(Serialize, ToSchema)]
pub(crate) struct SavedMessagesRemoved {
    #[schema(minimum = 0, maximum = 1000)]
    pub(super) removed: i64,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Position {
    pub(super) saved_at: String,
    pub(super) message_id: Uuid,
}
