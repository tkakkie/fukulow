//! Locked authority for ordinary Channel Sends.

use std::collections::{BTreeSet, HashMap};

use sqlx::PgConnection;
use uuid::Uuid;

use crate::auth::{self, Action, Actor, Resource, Role, authorize};

use super::{ChannelLock, SendTargetAccess};
use crate::channels::ChannelKind;

impl ChannelLock {
    /// None identifies a locked DM. Ordinary results follow candidate order.
    pub(crate) async fn lock_send_set(
        tx: &mut PgConnection,
        organization: Uuid,
        channel: Uuid,
        candidates: &[((Uuid, i64), &[Uuid])],
    ) -> Result<Option<Vec<SendTargetAccess>>, sqlx::Error> {
        let channel_state = lock_channel(tx, organization, channel).await?;
        if matches!(channel_state, Some((ChannelKind::Dm, _, _))) {
            return Ok(None);
        }
        let ids: Vec<_> = candidates
            .iter()
            .flat_map(|&(sender, targets)| std::iter::once(sender.0).chain(targets.iter().copied()))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let members = auth::member_queries::lock_send_members(tx, organization, &ids).await?;
        let grants = if channel_state.is_some() {
            lock_grants(tx, organization, channel, &ids).await?
        } else {
            Vec::new()
        };
        let grants: HashMap<_, _> = grants.into_iter().collect();
        let members: HashMap<_, _> = members
            .into_iter()
            .map(|(id, revision, role)| (id, (revision, role)))
            .collect();
        let can_read = |id, revision, role: Role| {
            channel_state.is_some_and(|(_, public, _)| {
                authorize(
                    Actor::Member {
                        organization,
                        role,
                        channel_member: grants.get(&id) == Some(&revision),
                        channel_manager: false,
                    },
                    Action::ReadChannel,
                    Resource::Channel {
                        organization,
                        // NULL visibility fails closed and confers no public access.
                        public: public == Some(true),
                    },
                )
                .allowed
            })
        };
        let archived = channel_state.is_some_and(|(_, _, archived)| archived);
        let tickets = candidates
            .iter()
            .map(|&(sender, targets)| {
                let sender_visible = members
                    .get(&sender.0)
                    .filter(|&&(revision, _)| revision == sender.1)
                    .map(|&(revision, role)| can_read(sender.0, revision, role));
                let accepted_targets = if sender_visible == Some(true) {
                    targets
                        .iter()
                        .copied()
                        .filter(|id| {
                            members
                                .get(id)
                                .is_some_and(|&(revision, role)| can_read(*id, revision, role))
                        })
                        .collect()
                } else {
                    Vec::new()
                };
                SendTargetAccess {
                    sender_visible,
                    archived,
                    accepted_targets,
                }
            })
            .collect();
        Ok(Some(tickets))
    }
}

async fn lock_channel(
    tx: &mut PgConnection,
    organization: Uuid,
    channel: Uuid,
) -> Result<Option<(ChannelKind, Option<bool>, bool)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT kind, visibility='public', archived_at IS NOT NULL FROM channels \
         WHERE organization_id=$1 AND id=$2 FOR SHARE",
    )
    .bind(organization)
    .bind(channel)
    .fetch_optional(tx)
    .await
}

async fn lock_grants(
    tx: &mut PgConnection,
    organization: Uuid,
    channel: Uuid,
    ids: &[Uuid],
) -> Result<Vec<(Uuid, i64)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT member_id,membership_revision FROM channel_members \
         WHERE organization_id=$1 AND channel_id=$2 AND member_id=ANY($3) \
         ORDER BY member_id FOR SHARE",
    )
    .bind(organization)
    .bind(channel)
    .bind(ids)
    .fetch_all(tx)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        channels::tests::{member, organization},
        database,
        test_support::TestPools,
    };
    use sqlx::PgPool;

    #[fukulow_test::test]
    async fn send_set_channel_and_grant_locks_require_matching_organization(pool: PgPool) {
        let pools = TestPools::new(pool).await;
        let org = organization(&pools.admin).await;
        let foreign = organization(&pools.admin).await;
        let sender = Uuid::new_v4();
        member(&pools.admin, org, sender, "member").await;
        let id = Uuid::new_v4();
        let mut seed = pools.admin.begin().await.unwrap();
        sqlx::query("INSERT INTO channels (organization_id,id,name,visibility) VALUES ($1,$2,'private','private')")
            .bind(org).bind(id).execute(&mut *seed).await.unwrap();
        sqlx::query(
            "INSERT INTO channel_members (organization_id,channel_id,member_id) VALUES ($1,$2,$3)",
        )
        .bind(org)
        .bind(id)
        .bind(sender)
        .execute(&mut *seed)
        .await
        .unwrap();
        seed.commit().await.unwrap();

        let mut tx = pools.app.begin().await.unwrap();
        for scope in [None, Some(foreign), Some(org)] {
            if let Some(scope) = scope {
                database::set_organization(&mut tx, scope).await.unwrap();
            }
            let channel = lock_channel(&mut tx, org, id).await.unwrap();
            let grants = lock_grants(&mut tx, org, id, &[sender]).await.unwrap();
            if scope == Some(org) {
                assert!(matches!(
                    channel,
                    Some((ChannelKind::Channel, Some(false), false))
                ));
                assert_eq!(grants, vec![(sender, 0)]);
            } else {
                assert!(channel.is_none());
                assert!(grants.is_empty());
            }
        }
        tx.rollback().await.unwrap();
    }
}
