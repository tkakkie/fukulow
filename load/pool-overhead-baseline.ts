// Exact instrumentation hunks. Pool configuration and callers are excluded.
export const baselinePaths = [
  'server/src/database/stats.rs',
  'server/src/database/stats/checkout.rs',
  'server/src/database.rs',
  'server/src/main.rs',
] as const;

export function baselineSource(path: string, source: string): string {
  const replace = (before: string, after: string) => {
    if (source.split(before).length !== 2) throw new Error('Baseline hunk no longer matches: ' + path);
    source = source.replace(before, after);
  };
  const gate = (attribute: string, items: string[]) => {
    for (const item of items) replace(`\n${item}`, `\n${attribute}\n${item}`);
  };
  const tests = '#[cfg(test)]';
  const instrumentation = '#[cfg(any(test, feature = "internal-bench"))]';
  if (path === baselinePaths[0]) {
    gate(instrumentation, [
      'mod peaks;', 'use peaks::Peaks;', 'use std::{', 'impl PoolKind {',
      'const INTERVAL:', 'const WAIT_US:', 'const ACTIVE:',
      'struct Histogram(', 'impl Histogram {', 'struct Stats {', 'impl Stats {',
      'struct Wait<', 'impl Wait<', 'struct InFlight<', 'impl InFlight<',
      'impl Drop for InFlight<', 'impl Drop for Wait<', 'fn wait_us(',
    ]);
    gate(tests, [
      'use checkout::StatsHandle;', 'static STATS:', 'async fn acquire_with(',
      'pub async fn report_app_pools_periodically(', 'async fn report_split(', 'async fn report(',
    ]);
    replace('    sync::{\n        LazyLock,\n        atomic::{AtomicBool, AtomicU64, Ordering::Relaxed},\n    },',
      '    sync::atomic::{AtomicU64, Ordering::Relaxed},');
    replace('use sqlx::PgPool;\n', 'use sqlx::PgPool;\n#[cfg(test)]\nuse std::sync::{LazyLock, atomic::AtomicBool};\n');
    replace('    reporting: AtomicBool,', '    #[cfg(test)]\n    reporting: AtomicBool,');
    replace('            reporting: AtomicBool::new(false),', '            #[cfg(test)]\n            reporting: AtomicBool::new(false),');
    replace('    acquire_with(StatsHandle::Process(kind), pool).await',
      '    #[cfg(test)]\n    return acquire_with(StatsHandle::Process(kind), pool).await;\n    #[cfg(not(test))]\n    {\n        let _ = kind;\n        pool.acquire().await.map(Checkout::unmeasured)\n    }');
  } else if (path === baselinePaths[1]) {
    replace('use super::{PoolKind, STATS, Stats};', '#[cfg(test)]\nuse super::{PoolKind, STATS, Stats};');
    gate(tests, ['pub(super) enum StatsHandle {',
      'impl Deref for StatsHandle {', 'struct Lease {', 'impl Drop for Lease {']);
    replace('    lease: Lease,', '    #[cfg(test)]\n    lease: Lease,');
    replace('    pub(super) fn new(', '    #[cfg(test)]\n    pub(super) fn new(');
    replace('    pub(crate) fn detach(', '    #[cfg(not(test))]\n    pub(super) fn unmeasured(connection: PoolConnection<Postgres>) -> Self {\n        Self { connection }\n    }\n\n    pub(crate) fn detach(');
    replace('    pub(crate) fn detach(self) -> PgConnection {\n        drop(self.lease);',
      '    pub(crate) fn detach(self) -> PgConnection {\n        #[cfg(test)]\n        drop(self.lease);');
    replace('        drop(self.lease);\n        let mut connection', '        #[cfg(test)]\n        drop(self.lease);\n        let mut connection');
  } else if (path === baselinePaths[2]) {
    gate(tests, ['pub use stats::report_app_pools_periodically;']);
  } else if (path === baselinePaths[3]) {
    replace('    let pool_metrics = tokio::spawn(fukulow_server::database::report_app_pools_periodically(\n        pools.clone(),\n        fukulow_server::observability::watermark_timing_snapshot,\n    ));\n', '');
    replace('        (Some(pool_metrics), false),\n', '');
  } else throw new Error('Path outside instrumentation allowlist');
  return source;
}
