use std::{collections::HashMap, sync::OnceLock};

use axum::http::StatusCode;
use ring::aead::LessSafeKey;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::{
    auth::{ApiError, Auth},
    channels::{self, ChannelKind},
    database,
};

use super::cursor;

pub(crate) mod handlers;
mod storage;
mod types;

use types::Position;
pub(crate) use types::{SavedMessage, SavedMessageIds, SavedMessagePage, SavedMessagesRemoved};

const LIMIT: i64 = 1000;
const PAGE_SIZE: usize = 50;

#[derive(Clone, Copy)]
pub(super) struct Owner {
    organization: Uuid,
    member: Uuid,
    revision: i64,
}

impl From<Auth> for Owner {
    fn from(auth: Auth) -> Self {
        Self {
            organization: auth.identity.organization.organization_id,
            member: auth.identity.member.id,
            revision: auth.membership_revision,
        }
    }
}

#[derive(Clone, Copy)]
struct Target {
    channel: Uuid,
    message: Uuid,
}

impl Owner {
    async fn require_current(self, tx: &mut PgConnection) -> Result<(), ApiError> {
        if !storage::current(tx, self).await? {
            return Err(ApiError::organization_unavailable());
        }
        Ok(())
    }

    fn scope(self) -> [u8; 32] {
        let mut scope = [0; 32];
        scope[..16].copy_from_slice(self.organization.as_bytes());
        scope[16..].copy_from_slice(self.member.as_bytes());
        scope
    }
}

async fn require_live_target(
    tx: &mut PgConnection,
    owner: Owner,
    target: Target,
) -> Result<(), ApiError> {
    match storage::target_state(tx, owner, target).await? {
        None => Err(ApiError::organization_unavailable()),
        Some((None,)) => Err(ApiError::channel_not_found()),
        Some((Some(true),)) => Err(ApiError(StatusCode::CONFLICT, "message_deleted", None)),
        Some((Some(false),)) => Ok(()),
    }
}

async fn save(pool: &PgPool, owner: Owner, target: Target) -> Result<(), ApiError> {
    database::organization_confirming_rollback(
        pool,
        owner.organization,
        ApiError::is_lock_contention,
        async |tx: &mut PgConnection| {
            save_in(tx, owner, target)
                .await
                .map_err(ApiError::classify_write_contention)
        },
    )
    .await
}

async fn save_in(tx: &mut PgConnection, owner: Owner, target: Target) -> Result<(), ApiError> {
    require_live_target(tx, owner, target).await?;
    sqlx::query(database::LOCK_TIMEOUT_SQL)
        .execute(&mut *tx)
        .await?;
    storage::lock_owner(tx, owner).await?;
    storage::prune_deleted(tx, owner).await?;
    require_live_target(tx, owner, target).await?;
    let (count, already_saved) = storage::usage(tx, owner, target.message).await?;
    if already_saved {
        return Ok(());
    }
    if count >= LIMIT {
        return Err(ApiError(StatusCode::CONFLICT, "saved_message_limit", None));
    }
    Ok(storage::insert(tx, owner, target).await?)
}

async fn unsave(pool: &PgPool, owner: Owner, target: Target) -> Result<(), ApiError> {
    database::organization(pool, owner.organization, async |tx| {
        if !storage::remove(tx, owner, target).await? {
            return Err(ApiError::organization_unavailable());
        }
        Ok(())
    })
    .await
}

async fn clear_unavailable(pool: &PgPool, owner: Owner) -> Result<SavedMessagesRemoved, ApiError> {
    database::organization_confirming_rollback(
        pool,
        owner.organization,
        ApiError::is_lock_contention,
        async |tx: &mut PgConnection| {
            clear_in(tx, owner)
                .await
                .map_err(ApiError::classify_write_contention)
        },
    )
    .await
}

async fn clear_in(tx: &mut PgConnection, owner: Owner) -> Result<SavedMessagesRemoved, ApiError> {
    owner.require_current(tx).await?;
    sqlx::query(database::LOCK_TIMEOUT_SQL)
        .execute(&mut *tx)
        .await?;
    storage::lock_owner(tx, owner).await?;
    let removed = storage::remove_unavailable(tx, owner)
        .await?
        .ok_or_else(ApiError::organization_unavailable)?;
    Ok(SavedMessagesRemoved { removed })
}

async fn visible_scopes(
    tx: &mut PgConnection,
    owner: Owner,
) -> Result<Vec<(Uuid, ChannelKind)>, ApiError> {
    let candidates = storage::owned_channels(tx, owner).await?;
    channels::search_scopes(
        tx,
        owner.organization,
        (owner.member, owner.revision),
        Some(&candidates),
    )
    .await?
    .ok_or_else(ApiError::organization_unavailable)
}

fn cursor_key() -> Result<&'static LessSafeKey, ApiError> {
    // Saved Messages also work when Search is disabled. Generate the key on
    // first use so startup needs no additional setup.
    static KEY: OnceLock<LessSafeKey> = OnceLock::new();
    if let Some(key) = KEY.get() {
        return Ok(key);
    }
    let key = cursor::new_key().map_err(|_| ApiError::internal())?;
    Ok(KEY.get_or_init(|| key))
}

async fn list(
    pool: &PgPool,
    owner: Owner,
    query: Result<Option<String>, ApiError>,
) -> Result<SavedMessagePage, ApiError> {
    database::organization_read_only(pool, owner.organization, async |tx: &mut PgConnection| {
        owner.require_current(tx).await?;
        let position = query?
            .as_deref()
            .map(|token| {
                cursor::decode(cursor_key()?, &owner.scope(), token)
                    .ok_or_else(ApiError::bad_request)
            })
            .transpose()?;
        let scopes: HashMap<_, _> = visible_scopes(tx, owner).await?.into_iter().collect();
        read_page(tx, owner, &scopes, position).await
    })
    .await
}

async fn read_page(
    tx: &mut PgConnection,
    owner: Owner,
    scopes: &HashMap<Uuid, ChannelKind>,
    position: Option<Position>,
) -> Result<SavedMessagePage, ApiError> {
    let ids: Vec<_> = scopes.keys().copied().collect();
    let unavailable_count = storage::unavailable_count(tx, owner, &ids).await?;
    let mut rows = storage::page_items(tx, owner, &ids, position, PAGE_SIZE as i64 + 1).await?;
    let next_cursor = if rows.len() > PAGE_SIZE {
        rows.truncate(PAGE_SIZE);
        let (saved_at, message) = rows.last().ok_or_else(ApiError::internal)?;
        let position = Position {
            saved_at: saved_at.clone(),
            message_id: message.id,
        };
        Some(cursor::encode(cursor_key()?, &owner.scope(), &position)?)
    } else {
        None
    };
    let items = rows
        .into_iter()
        .map(|(saved_at, message)| {
            let channel_kind = scopes
                .get(&message.channel_id)
                .copied()
                .ok_or_else(ApiError::internal)?;
            Ok(SavedMessage {
                saved_at,
                channel_kind,
                message,
            })
        })
        .collect::<Result<_, ApiError>>()?;
    Ok(SavedMessagePage {
        items,
        next_cursor,
        unavailable_count,
    })
}

async fn ids(
    pool: &PgPool,
    owner: Owner,
    query: Result<(), ApiError>,
) -> Result<SavedMessageIds, ApiError> {
    database::organization_read_only(pool, owner.organization, async |tx: &mut PgConnection| {
        owner.require_current(tx).await?;
        query?;
        let ids: Vec<_> = visible_scopes(tx, owner)
            .await?
            .into_iter()
            .map(|(id, _)| id)
            .collect();
        Ok(storage::ids(tx, owner, &ids).await?)
    })
    .await
}
