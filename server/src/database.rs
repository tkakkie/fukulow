mod context;
mod error;
pub(crate) mod generic_plan;
mod owner;
mod pool;
mod ready;
mod request_checkout;
mod request_timing;
mod scoped_checkout;
mod transaction;

pub(crate) use context::organization_confirming_rollback;
pub(crate) use context::organization_detached;
pub(crate) use context::organization_read_only_detached;
pub(crate) use context::set_organization;
pub use context::{account, account_read_only, organization, organization_read_only};
pub(crate) use context::{organization_statement, organization_statement_sql};
pub use error::InternalError;
pub use pool::{AppPools, PoolConfig};
pub use stats::report_app_pools_periodically;
pub(crate) use stats::{Checkout, PoolKind, acquire, acquire_from};
#[cfg(test)]
pub(crate) use stats::{
    report_pool_periodically, test_acquisitions, test_acquisitions_by_pool, test_checkout_peak,
    test_inherit_acquisitions, test_pool_row,
};

pub(crate) use owner::LOCK_TIMEOUT_SQL;
#[cfg(test)]
use owner::check_server_version;
pub use owner::{
    MigrationFailure, grants, migrate, migrate_and_grant, roles, validate_migrations,
    validate_server_version,
};
pub(crate) use ready::ready;
pub use scoped_checkout::ScopedCheckout;
pub use transaction::read_only;
use transaction::{Access, Discard, transaction};
pub(crate) use transaction::{deployment_transaction, detached_query};

#[cfg(test)]
pub(crate) mod test_support;
#[cfg(test)]
pub(crate) mod tests;

#[cfg(feature = "internal-bench")]
pub use stats::PoolBenchmark;

// Keep the pool baseline's independent checkout implementation at its pinned paths.
#[path = "database"]
mod pool_stats {
    use super::AppPools;

    mod stats;
    pub use stats::*;
}

use request_checkout as stats;
pub(crate) use request_timing::{enable_checkout_timing, measure_checkouts};
