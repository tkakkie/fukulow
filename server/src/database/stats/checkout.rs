use super::request_timing::HoldTiming;
use super::{PoolKind, STATS, Stats};
use sqlx::{PgConnection, Postgres, pool::PoolConnection};
use std::{
    future::Future,
    ops::{Deref, DerefMut},
};

pub(super) enum StatsHandle {
    Process(PoolKind),
    #[cfg(test)]
    Test(std::sync::Arc<Stats>),
}

impl Deref for StatsHandle {
    type Target = Stats;

    fn deref(&self) -> &Stats {
        match self {
            Self::Process(kind) => &STATS[*kind as usize],
            #[cfg(test)]
            Self::Test(stats) => stats,
        }
    }
}

pub(crate) struct Checkout {
    // End application ownership before SQLx can start returning the slot.
    lease: Lease,
    connection: PoolConnection<Postgres>,
}

impl Checkout {
    pub(super) fn new(
        stats: StatsHandle,
        armed: bool,
        connection: PoolConnection<Postgres>,
        request_id: Option<uuid::Uuid>,
    ) -> Self {
        Self {
            lease: Lease {
                stats,
                armed,
                timing: request_id.map(HoldTiming::start),
            },
            connection,
        }
    }

    pub(crate) fn detach(self) -> PgConnection {
        drop(self.lease);
        self.connection.detach()
    }

    pub(crate) fn close_on_drop(&mut self) {
        self.connection.close_on_drop();
    }

    pub(in crate::database) fn return_to_pool(self) -> impl Future<Output = ()> + Send + 'static {
        drop(self.lease);
        let mut connection = self.connection;
        connection.return_to_pool()
    }
}

impl Deref for Checkout {
    type Target = PgConnection;

    fn deref(&self) -> &PgConnection {
        &self.connection
    }
}

impl DerefMut for Checkout {
    fn deref_mut(&mut self) -> &mut PgConnection {
        &mut self.connection
    }
}

struct Lease {
    stats: StatsHandle,
    armed: bool,
    timing: Option<HoldTiming>,
}

impl Drop for Lease {
    fn drop(&mut self) {
        if let Some(timing) = self.timing.take() {
            timing.finish();
        }
        if self.armed {
            self.stats.peaks.leave_checkout();
        }
    }
}
