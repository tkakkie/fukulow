use super::{
    activity::{ActivityChange, ChangeScope},
    *,
};

#[cfg(test)]
mod tests;

#[derive(Serialize, Deserialize, ToSchema)]
pub struct MemberList {
    pub members: Vec<Member>,
}

/// Channel-owned sharing query, injected by the composition root. The query
/// correlates the current caller `u` and active candidate `m` in one snapshot.
pub trait MemberListVisibility {
    fn shared_channel_sql() -> String;
}

#[derive(Debug, Serialize, Deserialize, ToSchema, sqlx::FromRow)]
pub struct DisplayIdentity {
    pub id: Uuid,
    pub name: String,
    pub deactivated: bool,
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

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ChangeRoleRequest {
    pub role: Role,
}

/// The composition root supplies Channel-owned protection without auth depending
/// on channels. Both phases run under the Organization lock through COMMIT.
pub trait RoleChangeGuard: Sized {
    fn check_deactivation(
        &self,
        connection: &mut sqlx::PgConnection,
        organization: Uuid,
        target: Uuid,
    ) -> impl std::future::Future<Output = Result<(), ApiError>> + Send;

    fn lock(
        connection: &mut sqlx::PgConnection,
        organization: Uuid,
        target: Uuid,
    ) -> impl std::future::Future<Output = Result<Self, ApiError>> + Send;

    fn check(
        &self,
        connection: &mut sqlx::PgConnection,
        organization: Uuid,
        target: Uuid,
        role: Role,
    ) -> impl std::future::Future<Output = Result<(), ApiError>> + Send;
}

pub(crate) async fn lock_organization(
    tx: &mut sqlx::PgConnection,
    organization: Uuid,
) -> Result<(), ApiError> {
    sqlx::query(
        "SELECT organization_id FROM organizations WHERE organization_id=$1 FOR NO KEY UPDATE",
    )
    .bind(organization)
    .fetch_optional(tx)
    .await?
    .ok_or_else(ApiError::organization_unavailable)?;
    Ok(())
}

pub(crate) async fn share_organization(
    tx: &mut sqlx::PgConnection,
    organization: Uuid,
) -> Result<(), ApiError> {
    sqlx::query("SELECT organization_id FROM organizations WHERE organization_id=$1 FOR SHARE")
        .bind(organization)
        .fetch_optional(tx)
        .await?
        .ok_or_else(ApiError::organization_unavailable)?;
    Ok(())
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

#[utoipa::path(get, path = "/api/v1/orgs/{org}/members",
    params(("org" = Uuid, Path, description = "Organization id")),
    security(("cookie"=[]), ("bearer"=[])),
    responses((status=200, description="Active Members; no Account emails or credentials", body=MemberList),
    (status=400, description="Invalid Organization id", body=ErrorBody),
    (status=401, description="Account Session ended", body=ErrorBody),
    (status=404, description="organization_unavailable", body=ErrorBody),
    (status=500, description="Database failure", body=ErrorBody)))]
pub async fn list_members<V: MemberListVisibility>(
    State(state): State<AppState>,
    auth: Auth,
) -> Result<Response, ApiError> {
    auth.require(Action::ReadOrganization)?;
    // One statement keeps authorization and results in one non-locking snapshot.
    let sql = format!(
        "SELECT m.id,m.name,m.role,u.role FROM ({}) u JOIN users m ON m.organization_id=$1 AND m.deactivated_at IS NULL \
         WHERE u.role<>'guest' OR m.id=u.id OR EXISTS ({}) ORDER BY m.name,m.id",
        current_member_sql(false),
        V::shared_channel_sql()
    );
    let rows = crate::database::organization_read_only(
        &state.pool,
        auth.identity.organization.organization_id,
        async |tx: &mut sqlx::PgConnection| {
            sqlx::query_as::<_, (Uuid, String, Role, Role)>(&sql)
                .bind(auth.identity.organization.organization_id)
                .bind(auth.identity.member.id)
                .bind(auth.membership_revision)
                .fetch_all(tx)
                .await
        },
    )
    .await?;
    let role = rows
        .first()
        .map(|row| row.3)
        .ok_or_else(ApiError::organization_unavailable)?;
    authorization::require(
        Actor::Member {
            organization: auth.identity.organization.organization_id,
            role,
            channel_member: false,
            channel_manager: false,
        },
        Action::ReadOrganization,
        Resource::Organization(auth.identity.organization.organization_id),
    )?;
    let members = rows
        .into_iter()
        .map(|(id, name, role, _)| Member { id, name, role })
        .collect();
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(MemberList { members }),
    )
        .into_response())
}

#[utoipa::path(patch, path = "/api/v1/orgs/{org}/members/{id}/role", request_body=ChangeRoleRequest,
    params(("org" = Uuid, Path, description = "Organization id"), ("id"=Uuid, Path, description="Member id")),
    security(("cookie"=[]), ("bearer"=[])),
    responses((status=200, description="Updated active Member; only Owners can change Roles", body=Member),
    (status=400, description="Invalid input", body=ErrorBody),
    (status=401, description="Account Session ended", body=ErrorBody),
    (status=403, description="forbidden: caller is not an Owner", body=ErrorBody),
    (status=404, description="organization_unavailable or member_not_found", body=ErrorBody),
    (status=409, description="last_owner: the last active Owner cannot be demoted (takes precedence over last_channel_manager); last_channel_manager: a private Channel cannot lose its last usable manager (no Channel details)", body=ErrorBody),
    (status=413, description="Request too large", body=ErrorBody),
    (status=415, description="Expected application/json", body=ErrorBody),
    (status=500, description="Database failure", body=ErrorBody)))]
pub async fn change_role<G: RoleChangeGuard + Send + 'static>(
    State(state): State<AppState>,
    auth: Auth,
    path: Result<Path<(Uuid, Uuid)>, axum::extract::rejection::PathRejection>,
    ApiJson(input): ApiJson<ChangeRoleRequest>,
) -> Result<Response, ApiError> {
    let Path((org, id)) = path.map_err(|_| ApiError::bad_request())?;
    let task_state = state.clone();
    let row = tokio::spawn(async move {
    let state = task_state;
    let (row, mut notice) = crate::database::organization(&state.pool, auth.identity.organization.organization_id, async |tx: &mut sqlx::PgConnection| {
        lock_organization(&mut *tx, org).await?;
        let guard = G::lock(&mut *tx, org, id).await?;
        current_actor(&mut *tx, &auth, Action::ChangeRole).await?;
        if input.role != Role::Owner {
            let last_owner: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM users WHERE organization_id=$1 AND id=$2 AND role='owner' AND deactivated_at IS NULL)
                 AND NOT EXISTS (SELECT 1 FROM users WHERE organization_id=$1 AND id<>$2 AND role='owner' AND deactivated_at IS NULL)",
            )
            .bind(org)
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
            if last_owner {
                return Err(ApiError(StatusCode::CONFLICT, "last_owner", None));
            }
        }
        guard.check(&mut *tx, org, id, input.role).await?;
        let previous: Role = sqlx::query_scalar("SELECT role FROM users WHERE organization_id=$1 AND id=$2").bind(org).bind(id).fetch_one(&mut *tx).await?;
        let notice = if previous != input.role { state.session_changes.capture_activity(tx, org, id, ChangeScope::Role).await? } else { None };
        let row = sqlx::query_as::<_,(Uuid,String,Role)>("UPDATE users SET role=$3 WHERE organization_id=$1 AND id=$2 AND deactivated_at IS NULL RETURNING id,name,role")
            .bind(org).bind(id).bind(input.role).fetch_optional(&mut *tx).await.map_err(member_write_error)?
            .ok_or(ApiError(StatusCode::NOT_FOUND,"member_not_found",None))?;
        Ok::<_, ApiError>((row, notice))
    }).await?;
    if let Some(notice) = notice.as_mut() { notice.retire(); }
    state
        .session_changes
        .recheck_subscriptions(&state.pool, SubscriptionScope::Member(org, id))
        .await;
    if let Some(notice) = notice { notice.committed(state.pool.clone()); }
    Ok::<_, ApiError>(row)
    }).await??;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(Member {
            id: row.0,
            name: row.1,
            role: row.2,
        }),
    )
        .into_response())
}

pub(crate) fn member_write_error(error: sqlx::Error) -> ApiError {
    if error
        .as_database_error()
        .is_some_and(|e| e.constraint() == Some("users_last_owner"))
    {
        ApiError(StatusCode::CONFLICT, "last_owner", None)
    } else {
        error.into()
    }
}

// Batched Channel fallback composes this projection; auth retains table ownership.
// Bindless: it projects organization_id and every caller must constrain it to $1.
pub(crate) const ACTIVE_SCOPED_MEMBERS_SQL: &str = "SELECT organization_id,id,name,role,membership_revision FROM users WHERE deactivated_at IS NULL";

// Revisions only increase; a strictly older revision can never regain authority.
// Bindless: it projects organization_id and every caller must constrain it to $1.
pub(crate) const MEMBER_REVISIONS_SQL: &str =
    "SELECT organization_id,id,membership_revision FROM users";

/// Global maintenance exception: one Organization id, with wraparound, no tenant data.
pub(crate) async fn next_maintenance_organization(
    pool: &sqlx::PgPool,
    after: Option<Uuid>,
) -> Result<Option<Uuid>, sqlx::Error> {
    crate::database::read_only(pool, async |tx: &mut sqlx::PgConnection| {
        sqlx::query("SET LOCAL statement_timeout = '1s'")
            .execute(&mut *tx)
            .await?;
        sqlx::query_scalar("SELECT public.fukulow_next_maintenance_organization($1)")
            .bind(after)
            .fetch_one(tx)
            .await
    })
    .await
}

/// The restricted maintenance page returns up to 32 Organization ids in turn order.
/// With no active transaction timer, the function's 1 s timeout arms on entry
/// and terminates the backend if it fires (25P04). The caller bounds checkout
/// and work before function entry separately.
pub(crate) async fn receipt_discovery_organizations(
    pool: &sqlx::PgPool,
    after: Option<Uuid>,
) -> Result<Vec<Uuid>, sqlx::Error> {
    crate::database::detached_query(pool, async |connection: &mut sqlx::PgConnection| {
        sqlx::query_scalar("SELECT public.fukulow_receipt_discovery_organizations($1)")
            .bind(after)
            .fetch_one(connection)
            .await
    })
    .await
}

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

#[utoipa::path(post, path = "/api/v1/orgs/{org}/members/{id}/deactivate",
    params(("org" = Uuid, Path, description = "Organization id"), ("id"=Uuid, Path, description="Member id, not Account id")),
    security(("cookie"=[]), ("bearer"=[])),
    responses((status=204, description="Member deactivated; no body. Authorship and Account Sessions retained; revision incremented, old grants/rights unusable"),
    (status=400, description="Invalid ids", body=ErrorBody),
    (status=401, description="Authentication required (first check)", body=ErrorBody),
    (status=403, description="forbidden: base authorization requires Owner/Admin before target lookup; after lookup self-deactivation and Admin on Owner are forbidden, ahead of last_owner", body=ErrorBody),
    (status=404, description="Caller Membership organization_unavailable precedes authorization; then unknown, foreign or already inactive target member_not_found, including repeat requests", body=ErrorBody),
    (status=409, description="last_owner precedes last_channel_manager; a managed private Channel cannot lose its last usable manager (active/current Owner/Admin grant or Channel manager right). Public/unmanaged Channels excepted; no Channel details. Every denial leaves state unchanged", body=ErrorBody),
    (status=500, description="Database failure", body=ErrorBody)))]
pub async fn deactivate<G: RoleChangeGuard + Send + 'static>(
    State(state): State<AppState>,
    auth: Auth,
    path: Result<Path<(Uuid, Uuid)>, axum::extract::rejection::PathRejection>,
) -> Result<Response, ApiError> {
    let Path((org, id)) = path.map_err(|_| ApiError::bad_request())?;
    // Own COMMIT and signaling together, even if the HTTP future is cancelled.
    tokio::spawn(async move {
        let ((account, revision), mut notice) =
            deactivate_transaction::<G>(&state, &auth, org, id).await?;
        if let Some(notice) = notice.as_mut() {
            notice.retire();
        }
        state
            .session_changes
            .membership_revoked(org, account, revision);
        state
            .session_changes
            .recheck_subscriptions(&state.pool, SubscriptionScope::Member(org, id))
            .await;
        if let Some(notice) = notice {
            notice.committed(state.pool.clone());
        }
        Ok::<_, ApiError>(())
    })
    .await??;
    Ok((
        StatusCode::NO_CONTENT,
        [(header::CACHE_CONTROL, "no-store")],
    )
        .into_response())
}

async fn deactivate_transaction<G: RoleChangeGuard>(
    state: &AppState,
    auth: &Auth,
    org: Uuid,
    id: Uuid,
) -> Result<((Uuid, i64), Option<Box<dyn ActivityChange>>), ApiError> {
    crate::database::organization(&state.pool, org, async |tx: &mut sqlx::PgConnection| {
        lock_organization(tx, org).await?;
        let guard = G::lock(tx, org, id).await?;
        let actor = current_actor(tx, auth, Action::DeactivateMember).await?;
        let (target, _) = active_target(tx, org, id).await?.ok_or_else(ApiError::member_not_found)?;
        authorization::require(actor, Action::DeactivateMember, Resource::Member {
            organization: org, role: target.role, is_self: id == auth.identity.member.id,
        })?;
        if target.role == Role::Owner {
            let other_owner: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users WHERE organization_id=$1 AND id<>$2 AND role='owner' AND deactivated_at IS NULL)")
                .bind(org).bind(id).fetch_one(&mut *tx).await?;
            if !other_owner {
                return Err(ApiError(StatusCode::CONFLICT, "last_owner", None));
            }
        }
        guard.check_deactivation(tx, org, id).await?;
        let notice = state.session_changes.capture_activity(tx, org, id, ChangeScope::Membership).await?;
        // Route ids are Member ids. Resolve the Account only in this scoped UPDATE.
        let result = sqlx::query_as("UPDATE users SET deactivated_at=clock_timestamp() WHERE organization_id=$1 AND id=$2 AND deactivated_at IS NULL RETURNING account_id,membership_revision")
            .bind(org).bind(id).fetch_one(tx).await.map_err(member_write_error)?;
        Ok::<_, ApiError>((result, notice))
    }).await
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
