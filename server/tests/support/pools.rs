#[path = "../../src/test_support/pools.rs"]
mod pools;

use fukulow_server::database::{AppPools, PoolConfig};
pub use pools::{TestPools, app_pools, run};
