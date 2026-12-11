use serde::Serialize;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::{self, Action, ApiError, Auth, Role};

use super::{
    Channel, ChannelCapabilities, ChannelKind, ChannelVisibility, dms,
    visibility::visible_channel_sql,
};

const ORDINARY_CHANNEL: &str = "c.kind='channel'";
const ARCHIVED: &str = "c.archived_at IS NOT NULL";
const LIST_ORDER: &str = "ORDER BY lower(c.name COLLATE \"C\"), c.id";

// The caller can compose the visible list with Messages-owned Unread data in
// one snapshot without querying Channel tables outside their owning module.
pub(crate) async fn visible_list<'e, E: sqlx::PgExecutor<'e>>(
    executor: E,
    auth: &Auth,
    archived: Option<bool>,
) -> Result<Vec<Channel>, ApiError> {
    Ok(
        visible_channel_rows(executor, auth, ChannelSelection::List(archived))
            .await?
            .into_iter()
            .filter_map(|row| row.ordinary(auth.identity.organization.organization_id))
            .collect(),
    )
}

// Same visibility as `visible_list`, without reading descriptions the caller
// never uses (the author lookup only needs ids).
pub(crate) async fn visible_ids<'e, E: sqlx::PgExecutor<'e>>(
    executor: E,
    auth: &Auth,
) -> Result<Vec<Uuid>, ApiError> {
    Ok(visible_channel_rows(executor, auth, ChannelSelection::Ids)
        .await?
        .into_iter()
        .filter_map(|row| row.ordinary(auth.identity.organization.organization_id))
        .map(|channel| channel.id)
        .collect())
}

#[derive(sqlx::FromRow)]
pub(super) struct VisibleChannelRow {
    pub(super) id: Option<Uuid>,
    name: Option<String>,
    description: Option<String>,
    visibility: Option<ChannelVisibility>,
    role: Role,
    manager: bool,
    archived: bool,
}

impl VisibleChannelRow {
    pub(super) fn ordinary(self, organization: Uuid) -> Option<Channel> {
        let visibility = self.visibility?;
        let capabilities = ChannelCapabilities::for_visible(
            organization,
            self.role,
            matches!(visibility, ChannelVisibility::Public),
            self.manager,
            self.archived,
        );
        Some(Channel {
            kind: dms::OrdinaryChannelKind::Channel,
            id: self.id?,
            name: self.name?,
            description: self.description,
            visibility,
            archived: self.archived,
            capabilities,
        })
    }
}

pub(super) enum ChannelSelection {
    List(Option<bool>),
    Ids,
    ById(Uuid),
}

pub(super) async fn visible_channel_rows<'e, E: sqlx::PgExecutor<'e>>(
    executor: E,
    auth: &Auth,
    selection: ChannelSelection,
) -> Result<Vec<VisibleChannelRow>, ApiError> {
    auth.require(Action::ReadOrganization)?;
    let visible = visible_channel_sql();
    let (filter, order) = match selection {
        ChannelSelection::List(_) => (
            format!("{ORDINARY_CHANNEL} AND ($4::bool IS NULL OR ({ARCHIVED})=$4)"),
            LIST_ORDER,
        ),
        ChannelSelection::Ids => (ORDINARY_CHANNEL.into(), ""),
        ChannelSelection::ById(_) => ("c.id=$4".into(), ""),
    };
    let description = match selection {
        ChannelSelection::Ids => "NULL::text",
        _ => "c.description",
    };
    // The LEFT JOIN retains one empty row for an active Member with no visible Channels.
    let sql = format!(
        "SELECT c.id, c.name, {description} AS description, c.visibility, u.role, EXISTS (SELECT 1 FROM channel_members cm WHERE cm.organization_id=$1 AND cm.member_id=$2 AND cm.membership_revision=$3 AND cm.organization_id=c.organization_id AND cm.channel_id=c.id AND cm.member_id=u.id AND cm.membership_revision=u.membership_revision AND cm.manager) AS manager, \
         {ARCHIVED} AS archived FROM ({}) u \
         LEFT JOIN channels c ON c.organization_id = $1 AND ({filter}) AND ({visible}) \
         WHERE u.id = $2 AND u.membership_revision = $3 {order}",
        auth::member_queries::ACTIVE_MEMBERS_SQL
    );
    let query = sqlx::query_as(&sql)
        .bind(auth.identity.organization.organization_id)
        .bind(auth.identity.member.id)
        .bind(auth.membership_revision);
    let query = match selection {
        ChannelSelection::List(archived) => query.bind(archived),
        ChannelSelection::Ids => query,
        ChannelSelection::ById(id) => query.bind(id),
    };
    let rows = query.fetch_all(executor).await?;
    if rows.is_empty() {
        return Err(ApiError::organization_unavailable());
    }
    Ok(rows)
}

#[derive(Serialize, ToSchema)]
pub struct InitialTimelineChannel {
    /// The Channel name. Null for a DM.
    #[schema(required = true, min_length = 1, max_length = 128)]
    pub name: Option<String>,
    pub kind: ChannelKind,
    pub archived: bool,
}

pub(crate) async fn default_timeline_channel(
    pool: &sqlx::PgPool,
    auth: &Auth,
) -> Result<Option<Uuid>, ApiError> {
    let row: Option<Option<Uuid>> = crate::database::organization_statement(
        pool,
        &timeline_channel_sql("c.id", false),
        async |tx, sql| {
            sqlx::query_scalar(sql)
                .bind(auth.identity.organization.organization_id)
                .bind(auth.identity.member.id)
                .bind(auth.membership_revision)
                .fetch_optional(tx)
                .await
        },
    )
    .await?;
    row.ok_or_else(ApiError::organization_unavailable)
}

pub(crate) async fn timeline_channel(
    tx: &mut sqlx::PgConnection,
    auth: &Auth,
    channel: Option<Uuid>,
) -> Result<Option<(Uuid, InitialTimelineChannel)>, ApiError> {
    let sql = timeline_channel_sql(
        "c.id, c.name, c.kind, c.archived_at IS NOT NULL",
        channel.is_some(),
    );
    let query = sqlx::query_as(&sql)
        .bind(auth.identity.organization.organization_id)
        .bind(auth.identity.member.id)
        .bind(auth.membership_revision);
    let query = match channel {
        Some(id) => query.bind(id),
        None => query,
    };
    let (id, name, kind, archived): (Option<Uuid>, _, Option<ChannelKind>, _) = query
        .fetch_optional(tx)
        .await?
        .ok_or_else(ApiError::organization_unavailable)?;
    match id.zip(kind) {
        Some((id, kind)) => Ok(Some((
            id,
            InitialTimelineChannel {
                name,
                kind,
                archived,
            },
        ))),
        None if channel.is_some() => Err(ApiError::channel_not_found()),
        None => Ok(None),
    }
}

fn timeline_channel_sql(columns: &str, by_id: bool) -> String {
    let (filter, order) = if by_id {
        ("c.id=$4".into(), "")
    } else {
        (
            format!("{ORDINARY_CHANNEL} AND NOT ({ARCHIVED})"),
            LIST_ORDER,
        )
    };
    format!(
        "SELECT {columns} FROM ({}) u LEFT JOIN channels c ON c.organization_id=$1 \
         AND ({filter}) AND ({}) {order} LIMIT 1",
        auth::member_queries::current_member_sql(false),
        visible_channel_sql(),
    )
}
