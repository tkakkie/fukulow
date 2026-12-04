mod gates;
mod polling;
mod pools;

use crate::database::{AppPools, PoolConfig};

pub(crate) use gates::{Gate, Gates};
pub(crate) use polling::{
    Advisory, Blocked, Count, eventually, poll_until, wait_blocked, wait_blocked_or,
};
pub use pools::*;

pub(crate) fn with_connection_budget(pool: &sqlx::PgPool, total: u32) -> sqlx::PgPool {
    pool.options()
        .clone()
        .max_connections(total)
        .connect_lazy_with(pool.connect_options().as_ref().clone())
}
