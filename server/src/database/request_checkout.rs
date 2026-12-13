use super::{
    pool_stats,
    request_timing::{HoldTiming, WaitTiming},
};
use sqlx::{PgConnection, PgPool};
use std::{
    future::Future,
    ops::{Deref, DerefMut},
};

pub use super::pool_stats::*;

pub(crate) async fn acquire(pool: &PgPool) -> Result<Checkout, sqlx::Error> {
    measure(pool_stats::acquire(pool)).await
}

pub(crate) async fn acquire_from(pool: &PgPool, kind: PoolKind) -> Result<Checkout, sqlx::Error> {
    measure(pool_stats::acquire_from(pool, kind)).await
}

async fn measure(
    checkout: impl Future<Output = Result<pool_stats::Checkout, sqlx::Error>>,
) -> Result<Checkout, sqlx::Error> {
    let wait = WaitTiming::start();
    let checkout = checkout.await;
    let hold = wait.complete(checkout.is_ok());
    Ok(Checkout {
        hold,
        checkout: checkout?,
    })
}

pub(crate) struct Checkout {
    // Finish request ownership before dropping the pool lease.
    hold: Option<HoldTiming>,
    checkout: pool_stats::Checkout,
}

impl Checkout {
    pub(crate) fn detach(self) -> PgConnection {
        drop(self.hold);
        self.checkout.detach()
    }

    pub(crate) fn close_on_drop(&mut self) {
        self.checkout.close_on_drop();
    }

    pub(in crate::database) fn return_to_pool(self) -> impl Future<Output = ()> + Send + 'static {
        drop(self.hold);
        self.checkout.return_to_pool()
    }
}

impl Deref for Checkout {
    type Target = PgConnection;

    fn deref(&self) -> &PgConnection {
        &self.checkout
    }
}

impl DerefMut for Checkout {
    fn deref_mut(&mut self) -> &mut PgConnection {
        &mut self.checkout
    }
}
