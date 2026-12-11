use super::*;
use super::{
    create::{name_write_error, validate_name},
    read::{ChannelSelection, visible_channel_rows},
};
use auth::SessionFirstOrganizationAuth;
use axum::extract::{Path, rejection::PathRejection};

#[derive(Deserialize, ToSchema)]
#[serde(untagged, deny_unknown_fields)]
pub enum UpdateChannelRequest {
    #[schema(max_properties = 1)]
    Rename {
        #[schema(min_length = 1, max_length = 128)]
        name: String,
    },
    #[schema(max_properties = 1)]
    Archive { archived: bool },
    #[schema(max_properties = 1)]
    Description {
        /// Up to 250 Unicode scalars. An empty string clears the description.
        #[schema(max_length = 250)]
        description: String,
    },
}

fn dm_channel_fixed() -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, "dm_channel_fixed", None)
}

pub(super) fn channel_archived() -> ApiError {
    ApiError(StatusCode::CONFLICT, "channel_archived", None)
}

/// Read one accessible ordinary Channel, including archived Channels.
#[utoipa::path(get, path = "/api/v1/orgs/{org}/channels/{id}",
    params(("org" = Uuid, Path), ("id" = Uuid, Path)),
    security(("cookie" = []), ("bearer" = [])),
    responses((status = 200, description = "Accessible ordinary Channel", body = Channel),
        (status = 400, description = "Invalid path or dm_channel_fixed for an accessible DM", body = ErrorBody),
        (status = 401, description = "Account Session unavailable", body = ErrorBody),
        (status = 404, description = "organization_unavailable or channel not found", body = ErrorBody),
        (status = 500, description = "Database failure", body = ErrorBody)))]
pub async fn get_channel(
    State(state): State<AppState>,
    SessionFirstOrganizationAuth(auth): SessionFirstOrganizationAuth,
    path: Result<Path<(Uuid, Uuid)>, PathRejection>,
) -> Result<Response, ApiError> {
    let Path((_, id)) = path.map_err(|_| ApiError::bad_request())?;
    let auth = auth.ok_or_else(ApiError::organization_unavailable)?;
    let org = auth.identity.organization.organization_id;
    let channel = crate::database::organization_read_only(
        &state.pool,
        org,
        async |tx: &mut sqlx::PgConnection| {
            let row = visible_channel_rows(tx, &auth, ChannelSelection::ById(id))
                .await?
                .pop()
                .ok_or_else(ApiError::channel_not_found)?;
            if row.id.is_none() {
                return Err(ApiError::channel_not_found());
            }
            row.ordinary(org).ok_or_else(dm_channel_fixed)
        },
    )
    .await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(channel)).into_response())
}

/// Supply exactly one of name, archived or description. An authorized no-op returns 204.
#[utoipa::path(patch, path = "/api/v1/orgs/{org}/channels/{id}",
    params(("org" = Uuid, Path), ("id" = Uuid, Path)),
    request_body = UpdateChannelRequest, security(("cookie" = []), ("bearer" = [])),
    responses((status = 204, description = "Channel updated or already in the requested state"),
        (status = 400, description = "Invalid path or input; dm_channel_fixed for an accessible DM", body = ErrorBody),
        (status = 401, description = "Account Session unavailable", body = ErrorBody),
        (status = 403, description = "forbidden: current Member may not change this Channel", body = ErrorBody),
        (status = 404, description = "organization_unavailable or channel not found", body = ErrorBody),
        (status = 409, description = "channel_archived or channel name already exists", body = ErrorBody),
        (status = 413, description = "Request body exceeds the size limit", body = ErrorBody),
        (status = 415, description = "Requires application/json", body = ErrorBody),
        (status = 500, description = "Database or worker failure", body = ErrorBody),
        (status = 503, description = "lock_contention on a lock timeout (no Retry-After)", body = ErrorBody)))]
pub async fn update_channel(
    State(state): State<AppState>,
    SessionFirstOrganizationAuth(auth): SessionFirstOrganizationAuth,
    path: Result<Path<(Uuid, Uuid)>, PathRejection>,
    ApiJson(input): ApiJson<UpdateChannelRequest>,
) -> Result<Response, ApiError> {
    let Path((_, channel)) = path.map_err(|_| ApiError::bad_request())?;
    match &input {
        UpdateChannelRequest::Rename { name } => validate_name(name)?,
        UpdateChannelRequest::Description { description }
            if description.chars().count() > 250
                || description.chars().any(|c| c.is_control() && c != '\n') =>
        {
            return Err(ApiError::bad_request());
        }
        _ => {}
    }
    let auth = auth.ok_or_else(ApiError::organization_unavailable)?;
    let organization = auth.identity.organization.organization_id;
    tokio::spawn(async move {
        let changed = crate::database::organization_confirming_rollback(
            &state.pool,
            organization,
            ApiError::is_lock_contention,
            async |tx: &mut sqlx::PgConnection| {
                update(tx, &auth, channel, input)
                    .await
                    .map_err(ApiError::classify_write_contention)
            },
        )
        .await?;
        if changed {
            state.session_changes.channel_changed(
                state.pool,
                organization,
                auth::activity::ChannelChange::Metadata { channel },
            );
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

async fn update(
    tx: &mut sqlx::PgConnection,
    auth: &Auth,
    channel: Uuid,
    input: UpdateChannelRequest,
) -> Result<bool, ApiError> {
    let org = auth.identity.organization.organization_id;
    sqlx::query(crate::database::LOCK_TIMEOUT_SQL)
        .execute(&mut *tx)
        .await?;
    auth::organizations::lock_organization(tx, org).await?;
    let (actor, resource, archived) = match lock_channel_access(
        tx,
        org,
        (auth.identity.member.id, auth.membership_revision),
        channel,
        ChannelLock::NoKeyUpdate,
    )
    .await?
    {
        LockedAccess::OrganizationUnavailable => return Err(ApiError::organization_unavailable()),
        LockedAccess::ChannelUnavailable => return Err(ApiError::channel_not_found()),
        LockedAccess::Visible {
            actor,
            resource,
            archived,
        } => (actor, resource, archived),
    };
    if matches!(resource, Resource::Dm { .. }) {
        return Err(dm_channel_fixed());
    }
    if !matches!(input, UpdateChannelRequest::Archive { .. }) {
        auth::authorization::require(actor, Action::RenameChannel, resource)?;
        if archived {
            return Err(channel_archived());
        }
    }
    match input {
        UpdateChannelRequest::Rename { name } => {
            let result = sqlx::query(
                "UPDATE channels SET name=$3 WHERE organization_id=$1 AND id=$2 \
                 AND name COLLATE \"C\" IS DISTINCT FROM $3",
            )
            .bind(org)
            .bind(channel)
            .bind(name)
            .execute(tx)
            .await
            .map_err(name_write_error)?;
            Ok(result.rows_affected() != 0)
        }
        UpdateChannelRequest::Description { description } => {
            let result = sqlx::query(
                "UPDATE channels SET description=$3 WHERE organization_id=$1 AND id=$2 \
                 AND description COLLATE \"C\" IS DISTINCT FROM $3",
            )
            .bind(org)
            .bind(channel)
            .bind((!description.is_empty()).then_some(description))
            .execute(tx)
            .await?;
            Ok(result.rows_affected() != 0)
        }
        UpdateChannelRequest::Archive { archived: desired } => {
            auth::authorization::require(actor, Action::ArchiveChannel, resource)?;
            if archived == desired {
                return Ok(false);
            }
            sqlx::query(
                "UPDATE channels SET archived_at=CASE WHEN $3 THEN now() ELSE NULL END \
                 WHERE organization_id=$1 AND id=$2",
            )
            .bind(org)
            .bind(channel)
            .bind(desired)
            .execute(tx)
            .await?;
            Ok(true)
        }
    }
}
