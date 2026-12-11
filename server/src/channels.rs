use axum::{
    Json,
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    AppState,
    auth::{
        self, Action, Actor, ApiError, ApiJson, Auth, Capability, ErrorBody, Resource, Role,
        authorize,
    },
};

#[derive(Debug, Serialize, Deserialize, ToSchema, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case")]
pub enum ChannelVisibility {
    Public,
    Private,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct Channel {
    pub id: Uuid,
    pub kind: dms::OrdinaryChannelKind,
    /// 1..=128 Unicode scalar values.
    #[schema(min_length = 1, max_length = 128)]
    pub name: String,
    /// The Channel description, or null when unset.
    #[schema(required = true, min_length = 1, max_length = 250)]
    pub description: Option<String>,
    pub visibility: ChannelVisibility,
    pub archived: bool,
    pub capabilities: ChannelCapabilities,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct ChannelCapabilities {
    pub can_add_members: Capability,
    pub can_remove_members: Capability,
    pub can_leave: Capability,
    pub can_manage_managers: Capability,
    pub can_rename: Capability,
    pub can_archive: Capability,
}

impl ChannelCapabilities {
    pub(crate) fn for_dm(organization: Uuid, role: Role) -> Self {
        let actor = Actor::Member {
            organization,
            role,
            channel_member: true,
            channel_manager: false,
        };
        let resource = Resource::Dm { organization };
        Self {
            can_add_members: authorize(actor, Action::AddChannelMembers, resource),
            can_remove_members: authorize(actor, Action::RemoveChannelMembers, resource),
            can_manage_managers: authorize(actor, Action::ManageChannelManagers, resource),
            can_leave: authorize(actor, Action::LeaveChannel, resource),
            can_rename: authorize(actor, Action::RenameChannel, resource),
            can_archive: authorize(actor, Action::ArchiveChannel, resource),
        }
    }
    fn for_visible(
        organization: Uuid,
        role: Role,
        public: bool,
        manager: bool,
        archived: bool,
    ) -> Self {
        let actor = Actor::Member {
            organization,
            role,
            channel_member: true,
            channel_manager: manager,
        };
        let resource = Resource::Channel {
            organization,
            public,
        };
        let mut can_rename = authorize(actor, Action::RenameChannel, resource);
        if can_rename.allowed && archived {
            can_rename = Capability {
                allowed: false,
                reason: Some("channel_archived".into()),
            };
        }
        Self {
            can_manage_managers: authorize(actor, Action::ManageChannelManagers, resource),
            can_remove_members: authorize(actor, Action::RemoveChannelMembers, resource),
            can_leave: authorize(actor, Action::LeaveChannel, resource),
            can_add_members: authorize(actor, Action::AddChannelMembers, resource),
            can_archive: authorize(actor, Action::ArchiveChannel, resource),
            can_rename,
        }
    }
}

/// Identity and organization come from the session, never from request fields.
#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct CreateChannelRequest {
    /// 1..=128 Unicode scalar values; no NUL.
    /// Leading or trailing whitespace, as defined by Rust `str::trim()`, is rejected, not trimmed.
    /// Internal whitespace is allowed.
    #[schema(min_length = 1, max_length = 128)]
    pub name: String,
    pub visibility: ChannelVisibility,
}

#[derive(Clone, Copy, Serialize, Deserialize, ToSchema, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case")]
pub enum ChannelKind {
    Channel,
    Dm,
}

mod access;
pub(crate) mod activity;
pub mod archive;
mod create;
pub mod dms;
pub mod members;
mod read;
pub(crate) mod sections;
#[cfg(test)]
pub(crate) mod tests;
mod visibility;
pub(crate) use visibility::correlated_visibility_sql;
mod write_access;

pub use access::AccessChanges;
pub(crate) use access::AccessWatch;
#[cfg(test)]
pub(crate) use access::access_row_for_test;
pub use create::{__path_create_channel, create_channel};
pub(crate) use read::{
    InitialTimelineChannel, default_timeline_channel, timeline_channel, visible_ids, visible_list,
};
use visibility::visible_channel_sql;
#[cfg(test)]
pub(crate) use visibility::visible_members;
pub(crate) use visibility::{
    ArchiveAccess, is_visible, is_visible_on, is_visible_scoped, member_access, member_access_in,
    member_visibility_sql, search_scopes, search_scopes_sql, visible_archive_sql,
    visible_archive_state,
};
#[cfg(test)]
use visibility::{member_access_in_sql, member_access_sql, visible_members_sql};
pub(crate) use write_access::{
    ChannelLock, LockedAccess, authorize_send_targets, channel_access_in_snapshot,
    is_visible_for_write, lock_channel_access, lock_message_access_with_peer_check,
};
