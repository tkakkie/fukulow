use uuid::Uuid;

use crate::auth;

use super::ChannelKind;

// All Channel authorization paths share the same grant predicate (aliases c and u).
pub(super) fn visible_channel_sql() -> String {
    let public_roles = auth::authorization::channel_roles_sql(false);
    let explicit_roles = auth::authorization::channel_roles_sql(true);
    format!(
        "(c.kind='channel' AND c.visibility = 'public' AND u.role IN ({public_roles})) OR (u.role IN ({explicit_roles}) AND EXISTS (SELECT 1 FROM channel_members cm \
    WHERE cm.organization_id = c.organization_id AND cm.channel_id = c.id \
    AND cm.member_id = u.id AND cm.membership_revision = u.membership_revision AND (c.kind='channel' OR u.id IN(c.lower_member_id,c.higher_member_id))))"
    )
}

/// None means the captured Membership is no longer current. The empty result
/// for an active Member also covers a supplied Channel id that is not visible.
pub(crate) async fn search_scopes(
    tx: &mut sqlx::PgConnection,
    organization: Uuid,
    member: (Uuid, i64),
    filter: Option<&[Uuid]>,
) -> Result<Option<Vec<(Uuid, ChannelKind)>>, sqlx::Error> {
    let sql = search_scopes_sql(filter.map(|_| "$4"));
    let query = sqlx::query_as(&sql)
        .bind(organization)
        .bind(member.0)
        .bind(member.1);
    let query = match filter {
        Some(id) => query.bind(id),
        None => query,
    };
    let rows: Vec<(Option<Uuid>, Option<ChannelKind>)> = query.fetch_all(tx).await?;
    Ok((!rows.is_empty()).then(|| {
        rows.into_iter()
            .filter_map(|(id, kind)| id.zip(kind))
            .collect()
    }))
}

// The optional array is a trusted SQL expression. The LEFT JOIN preserves a
// current Member with no visible Channels, so callers can distinguish lost Membership.
pub(crate) fn search_scopes_sql(channel_ids: Option<&str>) -> String {
    let filter = channel_ids.map_or_else(String::new, |ids| format!("c.id=ANY({ids}) AND "));
    format!(
        "SELECT c.id, c.kind FROM ({}) u LEFT JOIN channels c ON c.organization_id=$1 \
         AND {filter}({})",
        auth::member_queries::current_member_sql(false),
        visible_channel_sql(),
    )
}

fn visibility_sql(member_sql: &str, channel_parameter: &str) -> String {
    let visible = visible_channel_sql();
    format!(
        "SELECT u.id, u.membership_revision, EXISTS (SELECT 1 FROM channels c \
         WHERE c.organization_id = $1 AND c.id = {channel_parameter} \
         AND ({visible})) AS visible FROM ({member_sql}) u"
    )
}

// None distinguishes Membership loss from an unavailable Channel in one snapshot.
pub(crate) async fn is_visible<'e, E: sqlx::PgExecutor<'e>>(
    executor: E,
    organization_id: Uuid,
    member: (Uuid, i64),
    channel_id: Uuid,
) -> Result<Option<bool>, sqlx::Error> {
    member_visibility(executor, organization_id, member, channel_id, false).await
}

pub(crate) enum ArchiveAccess {
    OrganizationUnavailable,
    ChannelUnavailable,
    Visible { archived: bool },
}

/// In one snapshot, check Membership and Channel access before reading archive state.
pub(crate) async fn visible_archive_state(
    connection: &mut sqlx::PgConnection,
    organization: Uuid,
    member: (Uuid, i64),
    channel: Uuid,
) -> Result<ArchiveAccess, sqlx::Error> {
    let sql = visible_archive_sql();
    let state = sqlx::query_scalar(&sql)
        .bind(organization)
        .bind(member.0)
        .bind(member.1)
        .bind(channel)
        .fetch_optional(connection)
        .await?;
    Ok(match state {
        None => ArchiveAccess::OrganizationUnavailable,
        Some(None) => ArchiveAccess::ChannelUnavailable,
        Some(Some(archived)) => ArchiveAccess::Visible { archived },
    })
}

pub(crate) fn visible_archive_sql() -> String {
    format!(
        "SELECT (SELECT c.archived_at IS NOT NULL FROM channels c \
         WHERE c.organization_id=$1 AND c.id=$4 AND ({})) AS archived FROM ({}) u",
        visible_channel_sql(),
        auth::member_queries::current_member_sql(false),
    )
}

pub(crate) async fn is_visible_scoped(
    pool: &sqlx::PgPool,
    organization: Uuid,
    member: (Uuid, i64),
    channel: Uuid,
) -> Result<Option<bool>, sqlx::Error> {
    crate::database::organization_statement(
        pool,
        &member_visibility_sql(false),
        async |connection: &mut sqlx::PgConnection, sql: &str| {
            sqlx::query_scalar(sql)
                .bind(organization)
                .bind(member.0)
                .bind(member.1)
                .bind(channel)
                .fetch_optional(connection)
                .await
        },
    )
    .await
}

pub(crate) async fn is_visible_on(
    checkout: &mut crate::database::ScopedCheckout,
    organization: Uuid,
    member: (Uuid, i64),
    channel: Uuid,
) -> Result<Option<bool>, sqlx::Error> {
    checkout
        .statement(
            organization,
            &member_visibility_sql(false),
            async |connection, query| {
                use sqlx::Row;
                query
                    .bind(member.0)
                    .bind(member.1)
                    .bind(channel)
                    .fetch_optional(connection)
                    .await?
                    .map(|row| row.try_get("visible"))
                    .transpose()
            },
        )
        .await
}

async fn member_visibility<'e, E: sqlx::PgExecutor<'e>>(
    executor: E,
    organization_id: Uuid,
    member: (Uuid, i64),
    channel_id: Uuid,
    lock: bool,
) -> Result<Option<bool>, sqlx::Error> {
    let sql = member_visibility_sql(lock);
    sqlx::query_scalar(&sql)
        .bind(organization_id)
        .bind(member.0)
        .bind(member.1)
        .bind(channel_id)
        .fetch_optional(executor)
        .await
}

// Projection reads compose this predicate with their data in one fresh snapshot
// after the commit barrier. Bind Organization, Member, revision, Channel in order.
pub(crate) fn member_visibility_sql(lock: bool) -> String {
    format!(
        "SELECT visible FROM ({}) visibility",
        visibility_sql(&auth::member_queries::current_member_sql(lock), "$4")
    )
}

/// Bind Organization, Member and revision. The Channel is a trusted outer column.
pub(crate) fn correlated_visibility_sql(channel: &str) -> String {
    visibility_sql(&auth::member_queries::current_member_sql(false), channel)
}

#[cfg(test)]
pub(super) fn visible_members_sql() -> String {
    format!(
        "SELECT v.id, v.membership_revision FROM ({}) v \
         JOIN UNNEST($3::uuid[], $4::bigint[]) candidate(id, revision) \
         ON v.id = candidate.id AND v.membership_revision = candidate.revision WHERE v.visible",
        visibility_sql(&auth::member_queries::candidate_members_sql(), "$2")
    )
}

// Match each socket's captured revision, including multiple epochs for the same Member.
#[cfg(test)]
pub(crate) async fn visible_members(
    pool: &sqlx::PgPool,
    organization_id: Uuid,
    channel_id: Uuid,
    members: &[(Uuid, i64)],
) -> Result<Vec<(Uuid, i64)>, sqlx::Error> {
    let (ids, revisions): (Vec<_>, Vec<_>) = members.iter().copied().unzip();
    sqlx::query_as(&visible_members_sql())
        .bind(organization_id)
        .bind(channel_id)
        .bind(ids)
        .bind(revisions)
        .fetch_all(pool)
        .await
}

pub(crate) async fn member_access(
    pool: &sqlx::PgPool,
    organization: Uuid,
    channel: Uuid,
    members: &[(Uuid, i64)],
) -> Result<Vec<(Uuid, i64, bool)>, sqlx::Error> {
    let (ids, revisions): (Vec<_>, Vec<_>) = members.iter().copied().unzip();
    let sql = member_access_sql();
    crate::database::organization_statement(
        pool,
        &sql,
        async |tx: &mut sqlx::PgConnection, sql: &str| {
            sqlx::query_as(sql)
                .bind(organization)
                .bind(channel)
                .bind(ids)
                .bind(revisions)
                .fetch_all(tx)
                .await
        },
    )
    .await
}

pub(crate) async fn member_access_in(
    connection: &mut sqlx::PgConnection,
    organization: Uuid,
    channel: Uuid,
    members: &[(Uuid, i64)],
) -> Result<Vec<(Uuid, i64, bool)>, sqlx::Error> {
    let (ids, revisions): (Vec<_>, Vec<_>) = members.iter().copied().unzip();
    let sql = member_access_in_sql();
    sqlx::query_as(&sql)
        .bind(organization)
        .bind(channel)
        .bind(ids)
        .bind(revisions)
        .fetch_all(connection)
        .await
}

pub(super) fn member_access_sql() -> String {
    format!(
        "SELECT v.id,v.membership_revision,v.visible FROM UNNEST($3::uuid[], $4::bigint[]) candidate(id,revision) \
         CROSS JOIN LATERAL ({} OFFSET 0) v",
        visibility_sql(
            &auth::member_queries::candidate_member_sql("candidate.id", "candidate.revision"),
            "$2"
        )
    )
}

// Context is already set before planning in this snapshot. Its bounded bulk
// scan avoids the extra index probes of the one-statement candidate path (#354).
pub(super) fn member_access_in_sql() -> String {
    format!(
        "SELECT v.id,v.membership_revision,v.visible FROM ({}) v JOIN UNNEST($3::uuid[], $4::bigint[]) candidate(id,revision) ON v.id=candidate.id AND v.membership_revision=candidate.revision",
        visibility_sql(&auth::member_queries::candidate_members_sql(), "$2")
    )
}
