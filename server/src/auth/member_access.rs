use super::{
    Action, Actor, ApiError, Auth, Resource, Role, authorization,
    member_queries::current_member_sql,
};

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
