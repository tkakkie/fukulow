use super::Entry;
use crate::test_support::Gates;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use uuid::Uuid;

#[derive(Default)]
pub(crate) struct SubscribeHooks {
    pub(crate) before_read: Gates<Uuid>,
    pub(crate) after_read: Gates<Uuid>,
    pub(crate) after_activity_check: Gates<Uuid>,
    pub(crate) reads: AtomicUsize,
}

pub(super) fn record_read(entries: &[Arc<Entry>]) {
    // A read batch is drawn from one registry (or uses synthetic test entries).
    if let Some(hooks) = entries
        .first()
        .and_then(|entry| entry.subscribe_hooks.as_ref())
    {
        hooks.reads.fetch_add(1, Ordering::Relaxed);
    }
}
