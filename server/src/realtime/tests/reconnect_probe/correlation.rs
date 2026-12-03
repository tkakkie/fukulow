use std::{
    collections::HashMap,
    sync::{
        Arc, LazyLock, Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
};

pub(super) const HEADER: &str = "x-fukulow-probe-attempt";
static NEXT_ID: AtomicU64 = AtomicU64::new(0);
type Evidence = Arc<OnceLock<&'static str>>;
static PENDING: LazyLock<Mutex<HashMap<u64, Evidence>>> = LazyLock::new(Mutex::default);

pub(super) struct Pending {
    pub(super) id: u64,
    pub(super) evidence: Evidence,
}

impl Pending {
    pub(super) fn new() -> Self {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let evidence = Arc::new(OnceLock::new());
        PENDING.lock().unwrap().insert(id, evidence.clone());
        Self { id, evidence }
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        PENDING.lock().unwrap().remove(&self.id);
    }
}

pub(super) fn take(id: u64) -> Option<Evidence> {
    PENDING.lock().unwrap().remove(&id)
}
