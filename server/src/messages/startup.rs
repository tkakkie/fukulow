use axum::{
    extract::{Query, State, rejection::QueryRejection},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use crate::{
    AppState,
    auth::{ApiError, Auth, ErrorBody},
    channels::InitialTimelineChannel,
};

use super::{
    ChannelList, MessageError, authors::AuthorIdentities, no_store_json,
    topics::TimelineProjection, unread,
};

mod snapshot;

#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct StartupQuery {
    /// Selected Channel. Defaults to the first visible active Channel in the list.
    pub channel_id: Option<Uuid>,
    /// Set to false for the Channel list alone. The Timeline is then null and `channel_id` is ignored.
    #[param(default = true)]
    pub timeline: Option<bool>,
}

#[derive(Serialize, ToSchema)]
pub struct StartupTimeline {
    pub channel_id: Uuid,
    /// The initial subscription resumes from this page's generation and event watermark.
    pub page: TimelineProjection,
    pub authors: AuthorIdentities,
}

#[derive(Serialize, ToSchema)]
pub struct StartupResponse {
    pub channel_list: ChannelList,
    /// Null when timeline=false or there is no selected Channel.
    pub timeline: Option<StartupTimeline>,
}

#[derive(Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct InitialTimelineQuery {
    /// Defaults to the first visible active ordinary Channel in Channel-list order.
    pub channel_id: Option<Uuid>,
    /// Expected Organization history generation, if known.
    pub history_generation: Option<Uuid>,
}

#[derive(Serialize, ToSchema)]
pub struct InitialTimeline {
    pub channel_id: Uuid,
    pub channel: InitialTimelineChannel,
    /// The requesting Member's read position for this Channel, equal to the Channel list's `read_seq` in the same snapshot.
    pub read_seq: i64,
    /// Subscribe after this page's event watermark in its history generation.
    pub page: TimelineProjection,
    pub authors: AuthorIdentities,
}

#[derive(Serialize, ToSchema)]
pub struct InitialTimelineResponse {
    /// Null when no active ordinary Channel is visible and no Channel was specified.
    #[schema(required = true)]
    pub timeline: Option<InitialTimeline>,
}

enum StartupError {
    Api(ApiError),
    Timeline(MessageError),
}

impl IntoResponse for StartupError {
    fn into_response(self) -> Response {
        match self {
            Self::Api(error) => error.into_response(),
            Self::Timeline(error) => error.into_response(),
        }
    }
}

impl From<ApiError> for StartupError {
    fn from(error: ApiError) -> Self {
        Self::Api(error)
    }
}

impl From<MessageError> for StartupError {
    fn from(error: MessageError) -> Self {
        Self::Timeline(error)
    }
}

impl From<sqlx::Error> for StartupError {
    fn from(error: sqlx::Error) -> Self {
        Self::Timeline(error.into())
    }
}

#[utoipa::path(get, path = "/api/v1/orgs/{org}/startup",
    params(("org" = Uuid, Path), StartupQuery),
    security(("cookie" = []), ("bearer" = [])),
    responses((status = 200, description = "Visible active Channels with counts and history generation. Includes the selected Channel's initial Timeline and authors by default", body = StartupResponse),
        (status = 400, description = "Invalid Organization id or query parameters", body = ErrorBody),
        (status = 401, description = "Account Session unavailable", body = ErrorBody),
        (status = 404, description = "organization_unavailable or channel not found", body = ErrorBody),
        (status = 409, description = "history_generation_changed between Channel list and Timeline snapshots", body = ErrorBody),
        (status = 503, description = "Projection watermark admission unavailable", body = ErrorBody,
            headers(("Retry-After" = inline(crate::auth::RetryAfterSeconds), description = "Jittered retry delay in seconds (1 through 5)"))),
        (status = 500, description = "Database failure or commit barrier timeout", body = ErrorBody)))]
pub async fn get_startup(
    State(state): State<AppState>,
    auth: Auth,
    query: Result<Query<StartupQuery>, QueryRejection>,
) -> Result<Response, impl IntoResponse> {
    let Query(query) = query.map_err(|_| StartupError::Timeline(MessageError::InvalidInput))?;
    let channel_list = unread::visible_channels(&state, &auth, false, None).await?;
    let timeline = if query.timeline.unwrap_or(true) {
        snapshot::startup_timeline(&state, &auth, &channel_list, query.channel_id).await?
    } else {
        None
    };
    Ok::<_, StartupError>(no_store_json(StartupResponse {
        channel_list,
        timeline,
    }))
}

#[utoipa::path(get, path = "/api/v1/orgs/{org}/initial-timeline",
    params(("org" = Uuid, Path), InitialTimelineQuery),
    security(("cookie" = []), ("bearer" = [])),
    responses((status = 200, description = "Initial Timeline, Channel header, Channel read position and readable authors in one snapshot; null for an empty default selection", body = InitialTimelineResponse),
        (status = 400, description = "Invalid Organization id or query parameters", body = ErrorBody),
        (status = 401, description = "Account Session unavailable", body = ErrorBody),
        (status = 404, description = "organization_unavailable or channel not found; inaccessible and unknown Channels are identical", body = ErrorBody),
        (status = 409, description = "history_generation_changed for a stale Organization epoch", body = ErrorBody),
        (status = 503, description = "Projection watermark admission unavailable", body = ErrorBody,
            headers(("Retry-After" = inline(crate::auth::RetryAfterSeconds), description = "Jittered retry delay in seconds (1 through 5)"))),
        (status = 500, description = "Database failure or commit barrier timeout", body = ErrorBody)))]
pub async fn get_initial_timeline(
    State(state): State<AppState>,
    auth: Auth,
    query: Result<Query<InitialTimelineQuery>, QueryRejection>,
) -> Result<Response, impl IntoResponse> {
    let Query(query) = query.map_err(|_| MessageError::InvalidInput)?;
    let timeline = snapshot::initial_timeline(&state, &auth, query).await?;
    Ok::<_, StartupError>(no_store_json(InitialTimelineResponse { timeline }))
}
