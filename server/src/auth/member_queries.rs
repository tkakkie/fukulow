use uuid::Uuid;

use super::{
    Action, Actor, ApiError, Auth, Member, Resource, Role, authorization, members::DisplayIdentity,
};

// Owned here so Channel authorization can compose one query without owning Member SQL.
// $1 is always the Organization. Reads never take Member row locks.
pub(crate) const ACTIVE_MEMBERS_SQL: &str = "SELECT id, membership_revision, role FROM users WHERE organization_id = $1 AND deactivated_at IS NULL";

pub(crate) fn current_member_sql(lock: bool) -> String {
    let locking = if lock { " FOR SHARE" } else { "" };
    format!("{ACTIVE_MEMBERS_SQL} AND id = $2 AND membership_revision = $3{locking}")
}

pub(crate) fn candidate_members_sql() -> String {
    format!("{ACTIVE_MEMBERS_SQL} AND id = ANY($3)")
}

// A correlated fan-out candidate keeps the Organization/Member index bound
// inside the LATERAL read, before RLS and revision filtering.
pub(crate) fn candidate_member_sql(id: &str, revision: &str) -> String {
    format!("{ACTIVE_MEMBERS_SQL} AND id = {id} AND membership_revision = {revision}")
}

// Message-scoped disclosure is authorized by its reader, including inactive or
// departed targets. This SQL does not widen the active Member directory.
pub(crate) const RETAINED_IDENTITIES_SQL: &str =
    "SELECT organization_id,id,name FROM users WHERE organization_id=$1";

pub(crate) async fn lock_send_members(
    connection: &mut sqlx::PgConnection,
    organization: Uuid,
    ids: &[Uuid],
) -> Result<Vec<(Uuid, i64, Role)>, sqlx::Error> {
    sqlx::query_as("SELECT id,membership_revision,role FROM users WHERE organization_id=$1 AND id=ANY($2) AND deactivated_at IS NULL ORDER BY id FOR SHARE")
        .bind(organization).bind(ids).fetch_all(connection).await
}

// Callers authorize the requested authors in the same read snapshot.
pub(crate) async fn display_identities(
    connection: &mut sqlx::PgConnection,
    organization: Uuid,
    authors: &[Uuid],
) -> Result<Vec<DisplayIdentity>, sqlx::Error> {
    sqlx::query_as("SELECT id,name,deactivated_at IS NOT NULL AS deactivated FROM users WHERE organization_id=$1 AND id=ANY($2) ORDER BY id")
        .bind(organization).bind(authors).fetch_all(connection).await
}

pub(crate) async fn current_actor(
    connection: &mut sqlx::PgConnection,
    auth: &Auth,
    action: Action,
) -> Result<Actor, ApiError> {
    let sql = format!("SELECT role FROM ({}) u", current_member_sql(true));
    let organization = auth.identity.organization.organization_id;
    let role: Role = sqlx::query_scalar(&sql)
        .bind(organization)
        .bind(auth.identity.member.id)
        .bind(auth.membership_revision)
        .fetch_optional(connection)
        .await?
        .ok_or_else(ApiError::organization_unavailable)?;
    let actor = Actor::Member {
        organization,
        role,
        channel_member: false,
        channel_manager: false,
    };
    authorization::require(actor, action, Resource::Organization(organization))?;
    Ok(actor)
}

// Batched Channel fallback composes this projection; auth retains table ownership.
// Bindless: it projects organization_id and every caller must constrain it to $1.
pub(crate) const ACTIVE_SCOPED_MEMBERS_SQL: &str = "SELECT organization_id,id,name,role,membership_revision FROM users WHERE deactivated_at IS NULL";

// Revisions only increase; a strictly older revision can never regain authority.
// Bindless: it projects organization_id and every caller must constrain it to $1.
pub(crate) const MEMBER_REVISIONS_SQL: &str =
    "SELECT organization_id,id,membership_revision FROM users";

pub(crate) async fn active_target(
    connection: &mut sqlx::PgConnection,
    organization: Uuid,
    id: Uuid,
) -> Result<Option<(Member, i64)>, sqlx::Error> {
    // Guest changes clear Channel rights before updating Role. Exclude new
    // sends' Member SHARE locks now, before taking any grant UPDATE lock.
    let row: Option<(String, Role, i64)> = sqlx::query_as("SELECT name,role,membership_revision FROM users WHERE organization_id=$1 AND id=$2 AND deactivated_at IS NULL FOR NO KEY UPDATE")
        .bind(organization).bind(id).fetch_optional(connection).await?;
    Ok(row.map(|(name, role, revision)| (Member { id, name, role }, revision)))
}

// Retained identity/eligibility snapshots for fixed-participant resources. The
// caller locks the whole sorted pair before touching any grants.
#[derive(sqlx::FromRow)]
pub(crate) struct Participant {
    pub id: Uuid,
    pub name: String,
    pub active: bool,
    pub membership_revision: i64,
    pub role: Role,
}

pub(crate) async fn participants(
    connection: &mut sqlx::PgConnection,
    organization: Uuid,
    ids: &[Uuid],
    lock: bool,
) -> Result<Vec<Participant>, sqlx::Error> {
    let locking = if lock { " FOR SHARE" } else { "" };
    let sql = format!(
        "SELECT id,name,deactivated_at IS NULL AS active,membership_revision,role FROM users WHERE organization_id=$1 AND id=ANY($2) ORDER BY id{locking}"
    );
    sqlx::query_as(&sql)
        .bind(organization)
        .bind(ids)
        .fetch_all(connection)
        .await
}

pub(crate) async fn require_current(
    connection: &mut sqlx::PgConnection,
    auth: &Auth,
) -> Result<(), ApiError> {
    let sql = format!(
        "SELECT EXISTS (SELECT 1 FROM ({} ) u)",
        current_member_sql(false)
    );
    let current: bool = sqlx::query_scalar(&sql)
        .bind(auth.identity.organization.organization_id)
        .bind(auth.identity.member.id)
        .bind(auth.membership_revision)
        .fetch_one(connection)
        .await?;
    if current {
        Ok(())
    } else {
        Err(ApiError::organization_unavailable())
    }
}

// Channel-owned fan-out composes this auth-owned live Session/Member projection.
pub(crate) fn notice_members_sql() -> &'static str {
    "SELECT u.organization_id,u.id,u.role,u.membership_revision,s.token_hash FROM users u JOIN account_sessions s ON s.account_id=u.account_id WHERE u.deactivated_at IS NULL AND s.expires_at>clock_timestamp()"
}

pub(crate) async fn notice_target(
    connection: &mut sqlx::PgConnection,
    organization: Uuid,
    target: Uuid,
) -> Result<Option<(Role, i64)>, sqlx::Error> {
    sqlx::query_as("SELECT role,membership_revision FROM users WHERE organization_id=$1 AND id=$2 AND deactivated_at IS NULL")
        .bind(organization).bind(target).fetch_optional(connection).await
}
