use axum::{
    Json,
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use uuid::Uuid;

use crate::{
    AppState,
    auth::{self, Action, Actor, ApiError, ApiJson, Auth, ErrorBody},
};

use super::{Channel, ChannelCapabilities, ChannelVisibility, CreateChannelRequest, dms};

pub(super) fn validate_name(name: &str) -> Result<(), ApiError> {
    auth::validate_text(name)?;
    if name.is_empty() || name.chars().count() > 128 || name != name.trim() {
        return Err(ApiError::bad_request());
    }
    Ok(())
}

pub(super) fn name_write_error(error: sqlx::Error) -> ApiError {
    if error.as_database_error().is_some_and(|error| {
        error.is_unique_violation()
            && error.constraint() == Some("channels_organization_name_unique")
    }) {
        ApiError::channel_name_already_exists()
    } else {
        error.into()
    }
}

/// Create a public or private channel with an organization-unique name.
/// Names are compared with ASCII case folding; non-ASCII characters are unchanged.
/// A private channel includes its creator as a member in the same transaction.
#[utoipa::path(post, path = "/api/v1/orgs/{org}/channels", request_body = CreateChannelRequest,
    params(("org" = Uuid, Path, description = "Organization id")),
    security(("cookie" = []), ("bearer" = [])),
    responses((status = 201, description = "Created Channel; a private Channel includes its creator as a Member", body = Channel),
        (status = 400, description = "Malformed Organization id, invalid Channel JSON or fields; name must be 1..=128 Unicode scalar values, NUL-free and without surrounding whitespace", body = ErrorBody),
        (status = 401, description = "Missing, invalid, expired, or revoked Account Session credential", body = ErrorBody),
        (status = 403, description = "forbidden: Guests cannot create Channels", body = ErrorBody),
        (status = 409, description = "Channel name already exists", body = ErrorBody),
        (status = 413, description = "Channel creation request body exceeds the size limit", body = ErrorBody),
        (status = 415, description = "Channel creation requires an application/json content type", body = ErrorBody),
        (status = 404, description = "Non-Member, unknown Organization or deactivated Member: organization_unavailable", body = ErrorBody),
        (status = 500, description = "Database failure while resolving the session or creating the Channel and its membership", body = ErrorBody)))]
pub async fn create_channel(
    State(state): State<AppState>,
    auth: Auth,
    ApiJson(input): ApiJson<CreateChannelRequest>,
) -> Result<Response, ApiError> {
    validate_name(&input.name)?;
    let organization_id = auth.identity.organization.organization_id;
    let task_state = state.clone();
    let channel = tokio::spawn(async move {
        let state = task_state;
        let channel = crate::database::organization(
            &state.pool,
            organization_id,
            async |tx: &mut sqlx::PgConnection| create(tx, &auth, organization_id, input).await,
        )
        .await?;
        state.session_changes.channel_changed(
            state.pool.clone(),
            organization_id,
            auth::activity::ChannelChange::Created {
                channel: channel.id,
                creator: auth.identity.member.id,
                public: matches!(channel.visibility, ChannelVisibility::Public),
            },
        );
        Ok::<_, ApiError>(channel)
    })
    .await??;
    Ok((
        StatusCode::CREATED,
        [(header::CACHE_CONTROL, "no-store")],
        Json(channel),
    )
        .into_response())
}

async fn create(
    tx: &mut sqlx::PgConnection,
    auth: &Auth,
    organization_id: Uuid,
    input: CreateChannelRequest,
) -> Result<Channel, ApiError> {
    if matches!(input.visibility, ChannelVisibility::Private) {
        auth::organizations::lock_organization(&mut *tx, organization_id).await?;
    }
    let actor = auth::member_access::current_actor(&mut *tx, auth, Action::CreateChannel).await?;
    let role = match actor {
        Actor::Member { role, .. } => role,
        _ => return Err(ApiError::forbidden()),
    };
    let channel = sqlx::query_as::<_, (Uuid, String, ChannelVisibility)>(
        "INSERT INTO channels (organization_id, id, name, visibility) \
             VALUES ($1, $2, $3, $4) RETURNING id, name, visibility",
    )
    .bind(organization_id)
    .bind(Uuid::new_v4())
    .bind(input.name)
    .bind(input.visibility)
    .fetch_one(&mut *tx)
    .await
    .map_err(name_write_error)?;
    let channel = Channel {
        kind: dms::OrdinaryChannelKind::Channel,
        id: channel.0,
        name: channel.1,
        description: None,
        capabilities: ChannelCapabilities::for_visible(
            organization_id,
            role,
            matches!(channel.2, ChannelVisibility::Public),
            matches!(channel.2, ChannelVisibility::Private),
            false,
        ),
        visibility: channel.2,
        archived: false,
    };
    if matches!(channel.visibility, ChannelVisibility::Private) {
        sqlx::query(
                "INSERT INTO channel_members (organization_id, channel_id, member_id, membership_revision, manager) \
                 VALUES ($1, $2, $3, $4, true)",
            )
            .bind(organization_id)
            .bind(channel.id)
            .bind(auth.identity.member.id)
            .bind(auth.membership_revision)
            .execute(&mut *tx)
            .await?;
    }
    Ok(channel)
}
