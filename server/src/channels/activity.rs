//! Organization notices are invalidations, never Message delivery or authorization grants.
use super::*;
use crate::lock_ignoring_poison;
use crate::observability::notice_permits::NoticeCaller;
use auth::activity::ChangeScope;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock, Weak, atomic::Ordering},
    time::Duration,
};
#[cfg(test)]
use std::{collections::HashSet, sync::atomic::AtomicBool};
use tokio::{
    sync::{Notify, Semaphore},
    time::Instant,
};
mod authorize;
mod buffer;
mod dms;
mod fallback_trace;
mod handoff;
mod holds;
mod notice_budget;
mod publish;
mod recheck;
mod revocations;
mod target_change;
#[cfg(test)]
mod test_hooks;
use authorize::Authorization;
pub(super) use authorize::joined_access_sql;
#[cfg(test)]
use authorize::{authorize_batch, directory_guests};
use buffer::{Buffer, Epoch, Pending, enqueue};
#[cfg(test)]
use buffer::{Proof, QueryToken};
pub(crate) use dms::DmPublication;
pub(crate) use handoff::NoticeFrame;
pub(crate) use holds::revocation_hold_counts;
use notice_budget::NoticeBudget;
#[cfg(test)]
use notice_budget::notice_query_slot;
use publish::ActivityBatch;
pub(crate) use publish::PublicationFence;
pub(super) use publish::SectionsPublication;
use revocations::{Capture, Check, Revocations};
#[cfg(test)]
use test_hooks::test_fault;
#[cfg(test)]
pub(crate) use test_hooks::{TestFault, fail, pause, pause_member, test_pause};

const PUBLISH_CAPACITY: u32 = 40;
const PUBLISH_DEADLINE: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Notice {
    ActivityReady,
    ActivityReset,
    ChannelActivity {
        channel_id: Uuid,
        #[schema(minimum = 1)]
        seq: i64,
    },
    ReadPositionChanged {
        channel_id: Uuid,
        #[schema(required = true)]
        topic_id: Option<Uuid>,
        #[schema(minimum = 0)]
        read_seq: i64,
    },
    ChannelAccessGained {
        channel_id: Uuid,
    },
    ChannelAccessRevoked {
        channel_id: Uuid,
    },
    ChannelListChanged,
    DmListChanged,
    SectionsChanged {
        generation: i64,
    },
    ChannelMembersChanged {
        channel_id: Uuid,
    },
    MembersChanged,
}
impl Notice {
    fn channel(&self) -> Option<Uuid> {
        match self {
            Self::ChannelActivity { channel_id, .. }
            | Self::ReadPositionChanged { channel_id, .. }
            | Self::ChannelAccessGained { channel_id }
            | Self::ChannelAccessRevoked { channel_id }
            | Self::ChannelMembersChanged { channel_id } => Some(*channel_id),
            _ => None,
        }
    }
    fn key(&self) -> (u8, Option<Uuid>, Option<Uuid>) {
        let kind = match self {
            Self::ChannelActivity { .. } => 0,
            Self::ReadPositionChanged { .. } => 1,
            Self::ChannelAccessGained { .. } | Self::ChannelAccessRevoked { .. } => 2,
            Self::ChannelListChanged => 3,
            Self::ChannelMembersChanged { .. } => 4,
            Self::MembersChanged => 5,
            Self::ActivityReset => 6,
            Self::ActivityReady => 7,
            Self::DmListChanged => 8,
            Self::SectionsChanged { .. } => 9,
        };
        (
            kind,
            self.channel(),
            match self {
                Self::ReadPositionChanged { topic_id, .. } => *topic_id,
                _ => None,
            },
        )
    }
}
enum Retirement<'a> {
    Notices,
    Mutation(&'a HashMap<Uuid, Capture>),
    MembershipLost(i64),
}
struct Entry {
    id: Uuid,
    organization: Uuid,
    member: (Uuid, i64),
    hash: Vec<u8>,
    notice_queries: Arc<OnceLock<NoticeBudget>>,
    buffer: Mutex<Buffer>,
    wake: Notify,
}
type Registry = Arc<Mutex<HashMap<Uuid, Arc<Entry>>>>;
#[derive(Clone)]
pub struct Activity {
    entries: Registry,
    capacity: Arc<Semaphore>,
    notice_queries: Arc<OnceLock<NoticeBudget>>,
    batches: Arc<Mutex<HashMap<(Uuid, Uuid), ActivityBatch>>>,
    #[cfg(test)]
    tasks: Arc<Mutex<HashMap<(Uuid, Uuid), tokio::task::AbortHandle>>>,
    #[cfg(test)]
    pub(crate) queries: Arc<std::sync::atomic::AtomicUsize>,
}
impl Default for Activity {
    fn default() -> Self {
        Self {
            entries: Default::default(),
            capacity: Arc::new(Semaphore::new(PUBLISH_CAPACITY as usize)),
            notice_queries: Default::default(),
            batches: Default::default(),
            #[cfg(test)]
            tasks: Default::default(),
            #[cfg(test)]
            queries: Default::default(),
        }
    }
}
pub(crate) struct Registration {
    id: Uuid,
    registry: Weak<Mutex<HashMap<Uuid, Arc<Entry>>>>,
    entry: Arc<Entry>,
}
impl Drop for Registration {
    fn drop(&mut self) {
        if let Some(registry) = self.registry.upgrade() {
            lock_ignoring_poison(&registry).remove(&self.id);
        }
        let mut b = lock_ignoring_poison(&self.entry.buffer);
        let Buffer {
            holds, revocations, ..
        } = &mut *b;
        holds.close(revocations);
    }
}
impl Activity {
    pub(crate) fn register(&self, auth: &Auth) -> Registration {
        let id = Uuid::new_v4();
        let entry = Arc::new(Entry {
            id,
            organization: auth.identity.organization.organization_id,
            member: (auth.identity.member.id, auth.membership_revision),
            hash: auth.session_hash(),
            notice_queries: self.notice_queries.clone(),
            buffer: Default::default(),
            wake: Notify::new(),
        });
        lock_ignoring_poison(&self.entries).insert(id, entry.clone());
        Registration {
            id,
            registry: Arc::downgrade(&self.entries),
            entry,
        }
    }
    fn snapshot(
        &self,
        organization: Uuid,
        epochs: Option<&HashMap<Uuid, u64>>,
    ) -> Vec<(Arc<Entry>, u64)> {
        lock_ignoring_poison(&self.entries)
            .values()
            .filter_map(|e| {
                if e.organization != organization {
                    return None;
                }
                let b = lock_ignoring_poison(&e.buffer);
                let epoch = b.epoch;
                epochs
                    .is_none_or(|epochs| epochs.get(&e.id) == Some(&epoch))
                    .then(|| (e.clone(), epoch))
            })
            .collect()
    }
    pub(crate) fn retire(&self, organization: Uuid, member: Uuid) {
        self.retire_inner(organization, member, Retirement::Notices);
    }
    pub(crate) fn retire_membership(&self, organization: Uuid, member: (Uuid, i64)) {
        self.retire_inner(organization, member.0, Retirement::MembershipLost(member.1));
    }
    fn retire_inner(&self, organization: Uuid, member: Uuid, retirement: Retirement<'_>) {
        for (entry, _) in self
            .snapshot(organization, None)
            .into_iter()
            .filter(|(e, _)| e.member.0 == member)
        {
            let mut b = lock_ignoring_poison(&entry.buffer);
            match retirement {
                Retirement::Mutation(captures) => {
                    if let Some(capture) = captures.get(&entry.id) {
                        capture.retire();
                    }
                }
                Retirement::MembershipLost(revision) if entry.member.1 == revision => {
                    b.revocations.retire_member();
                }
                Retirement::Notices | Retirement::MembershipLost(_) => {}
            }
            b.retire_notices();
        }
    }
}
impl Registration {
    pub(crate) async fn next(&self) -> Option<NoticeFrame> {
        loop {
            let notified = self.entry.wake.notified();
            #[cfg(test)]
            test_pause(
                self.entry.organization,
                Uuid::nil(),
                "dequeue",
                Some(self.entry.member.0),
            )
            .await;
            let (pending, wake_at) = {
                let mut b = lock_ignoring_poison(&self.entry.buffer);
                let now = Instant::now();
                let Buffer {
                    holds, revocations, ..
                } = &mut *b;
                holds.prune(revocations, now);
                let (retry, wake_at) = holds.due(now);
                if let Some(retry) = retry {
                    return Some(NoticeFrame::new(&self.entry, retry, true));
                }
                (b.pending.pop_front(), wake_at)
            };
            if let Some(pending) = pending {
                #[cfg(test)]
                test_pause(
                    self.entry.organization,
                    pending
                        .channel
                        .or(pending.notice.channel())
                        .unwrap_or(Uuid::nil()),
                    "handoff",
                    Some(self.entry.member.0),
                )
                .await;
                let mut b = lock_ignoring_poison(&self.entry.buffer);
                if !pending.recoverable()
                    || !pending.epoch.retained(&b)
                    || pending
                        .directory_epoch
                        .is_some_and(|epoch| b.directory_epoch != epoch)
                {
                    if b.pending.is_empty() {
                        b.reset = false;
                    }
                    continue;
                }
                let mut pending = pending;
                if b.reset || !pending.valid.valid() {
                    b.reset = false;
                    b.pending.clear();
                    pending.notice = Notice::ActivityReset;
                }
                return Some(NoticeFrame::new(&self.entry, pending, false));
            }
            if let Some(wake_at) = wake_at {
                tokio::select! {
                    () = notified => {},
                    () = tokio::time::sleep_until(wake_at) => {},
                }
            } else {
                notified.await;
            }
        }
    }
}
#[cfg(test)]
mod tests;
