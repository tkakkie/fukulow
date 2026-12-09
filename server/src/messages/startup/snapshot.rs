use std::ops::ControlFlow::{Break, Continue};

use sqlx::PgConnection;
use uuid::Uuid;

use crate::{
    AppState,
    auth::{self, Auth, member_queries::display_identities},
    channels, database,
};

use super::{InitialTimeline, InitialTimelineQuery, StartupError, StartupTimeline};
use crate::messages::{
    ChannelList, ListProjectionQuery, MessageError, admission,
    authors::{AuthorIdentities, readable_identities},
    error::dm_error,
    require_visible_scoped,
    topics::{
        TimelineProjection,
        projection::{read_initial_page, read_timeline},
    },
    unread::channel_read_position,
    watermark,
};

pub(super) async fn startup_timeline(
    state: &AppState,
    auth: &Auth,
    list: &ChannelList,
    channel_hint: Option<Uuid>,
) -> Result<Option<StartupTimeline>, MessageError> {
    let Some(channel_id) = channel_hint.or_else(|| list.channels.first().map(|row| row.channel.id))
    else {
        return Ok(None);
    };
    let listed = list.channels.iter().any(|row| row.channel.id == channel_id);
    let query = ListProjectionQuery {
        history_generation: Some(list.history_generation),
        ..Default::default()
    };
    read_timeline(state, auth, channel_id, query, async |tx, page| {
        let authors = timeline_authors(tx, auth, &page, listed).await?;
        Ok(Some(StartupTimeline {
            channel_id,
            page,
            authors,
        }))
    })
    .await
}

pub(super) async fn initial_timeline(
    state: &AppState,
    auth: &Auth,
    query: InitialTimelineQuery,
) -> Result<Option<InitialTimeline>, StartupError> {
    let organization = auth.identity.organization.organization_id;
    let mut candidate = match query.channel_id {
        Some(channel) => {
            let member = (auth.identity.member.id, auth.membership_revision);
            require_visible_scoped(&state.pool, organization, member, channel).await?;
            Some(channel)
        }
        None => channels::default_timeline_channel(&state.pool, auth).await?,
    };

    tokio::time::timeout(admission::WORK_TIMEOUT, async {
        loop {
            if let Some(channel) = candidate {
                watermark::read(state, organization, channel).await?;
            }
            let result = database::organization_read_only(&state.pool, organization, async |tx| {
                auth.require_current_session(tx).await?;
                let Some((channel_id, channel)) =
                    channels::timeline_channel(tx, auth, query.channel_id).await?
                else {
                    auth::history::validate(tx, organization, query.history_generation).await?;
                    return Ok::<_, StartupError>(Break(None));
                };
                // The default can change while waiting for the barrier. Always resolve
                // it in the page snapshot, and cross its own barrier before reading it.
                if Some(channel_id) != candidate {
                    return Ok(Continue(channel_id));
                }
                let page =
                    read_initial_page(tx, auth, channel_id, query.history_generation).await?;
                // The initial page's watermark is the committed Channel sequence in
                // this snapshot, which is also the list's missing-position fallback.
                let read_seq = channel_read_position(tx, auth, channel_id)
                    .await
                    .map_err(MessageError::from)?
                    .unwrap_or(page.as_of_seq);
                let listed =
                    matches!(channel.kind, channels::ChannelKind::Channel) && !channel.archived;
                let authors = timeline_authors(tx, auth, &page, listed).await?;
                Ok(Break(Some(InitialTimeline {
                    channel_id,
                    channel,
                    read_seq,
                    page,
                    authors,
                })))
            })
            .await?;
            match result {
                Break(timeline) => return Ok(timeline),
                Continue(channel) => candidate = Some(channel),
            }
        }
    })
    .await
    .map_err(|_| MessageError::from(database::InternalError::Deadline))?
}

async fn timeline_authors(
    tx: &mut PgConnection,
    auth: &Auth,
    page: &TimelineProjection,
    listed: bool,
) -> Result<AuthorIdentities, MessageError> {
    let senders = page.senders();
    if senders.is_empty() {
        return Ok(AuthorIdentities {
            identities: Vec::new(),
        });
    }
    if listed {
        // The page already proves authorship in a readable ordinary Channel.
        let identities =
            display_identities(tx, auth.identity.organization.organization_id, &senders).await?;
        Ok(AuthorIdentities { identities })
    } else {
        // A DM page alone does not authorize the independent author lookup.
        readable_identities(tx, auth, &senders)
            .await
            .map_err(dm_error)
    }
}
