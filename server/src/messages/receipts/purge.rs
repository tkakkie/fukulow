mod visit;

use super::{BATCH_ROWS, PURGE_TX_TIMEOUT_MS, has_expired_with_timeout, purge_with_timeout};
use crate::{
    auth::organizations::receipt_discovery_organizations,
    observability::RECEIPT_PURGE_MEASUREMENT_TARGET, shutdown::Shutdown,
};
use sqlx::PgPool;
use std::{
    collections::{HashSet, VecDeque},
    time::Duration,
};
use tokio::time::{Instant, timeout_at};
use uuid::Uuid;
use visit::Visit;

const BATCH_LIMIT: usize = 10;
const DISCOVERY_BUDGET: Duration = Duration::from_millis(100);
const TICK_BUDGET: Duration = Duration::from_millis(250);

fn transaction_timed_out(error: &sqlx::Error) -> bool {
    error
        .as_database_error()
        .is_some_and(|error| error.code().as_deref() == Some("25P04"))
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::messages) enum ReclaimOutcome {
    Complete,
    BatchTimedOut {
        organization: Uuid,
        committed_batches: usize,
    },
    Failed,
}

pub(in crate::messages) struct Purge {
    after: Option<Uuid>,
    sweep: u64,
    visit_sequence: u64,
    queue: VecDeque<Uuid>,
    queued: HashSet<Uuid>,
    transaction_timeout_ms: u32,
}

impl Default for Purge {
    fn default() -> Self {
        Self {
            after: None,
            sweep: 1,
            visit_sequence: 0,
            queue: VecDeque::new(),
            queued: HashSet::new(),
            transaction_timeout_ms: PURGE_TX_TIMEOUT_MS,
        }
    }
}

impl Purge {
    #[cfg(test)]
    pub(in crate::messages) fn without_transaction_timeout() -> Self {
        Self {
            transaction_timeout_ms: 0,
            ..Self::default()
        }
    }

    #[cfg(test)]
    pub(in crate::messages) fn is_queued(&self, organization: Uuid) -> bool {
        self.queue.contains(&organization) && self.queued.contains(&organization)
    }

    fn visit(&mut self, organization: Uuid, phase: &'static str) -> Visit {
        self.visit_sequence += 1;
        Visit::new(organization, self.sweep, self.visit_sequence, phase)
    }

    async fn discover(&mut self, pool: &PgPool) -> Result<bool, sqlx::Error> {
        let mut wrapped = false;
        for org in receipt_discovery_organizations(pool, self.after).await? {
            // Advance before I/O so a failed or timed-out probe still yields its turn.
            if self.after.is_some_and(|after| org <= after) {
                wrapped = true;
                self.sweep += 1;
            }
            self.after = Some(org);
            let mut visit = self.visit(org, "discovery");
            if self.queued.contains(&org) {
                visit.pending();
            } else {
                let expired =
                    has_expired_with_timeout(pool, org, self.transaction_timeout_ms).await;
                visit.result(
                    &expired,
                    if matches!(expired, Ok(true)) {
                        "pending"
                    } else {
                        "success"
                    },
                );
                if !expired? {
                    continue;
                }
                self.queued.insert(org);
                self.queue.push_back(org);
            }
        }
        Ok(wrapped)
    }

    async fn reclaim(&mut self, pool: &PgPool) -> Result<ReclaimOutcome, sqlx::Error> {
        for committed_batches in 0..BATCH_LIMIT {
            let Some(&org) = self.queue.front() else {
                break;
            };
            // Move to the tail before I/O so a timed-out batch still yields its turn.
            self.queue.rotate_left(1);
            let mut visit = self.visit(org, "reclaim");
            let result = purge_with_timeout(pool, org, self.transaction_timeout_ms).await;
            visit.result(&result, "success");
            let deleted = match result {
                Ok(deleted) => deleted,
                Err(error) if transaction_timed_out(&error) => {
                    return Ok(ReclaimOutcome::BatchTimedOut {
                        organization: org,
                        committed_batches,
                    });
                }
                Err(error) => return Err(error),
            };
            if deleted < BATCH_ROWS {
                self.queue.pop_back();
                self.queued.remove(&org);
            }
        }
        Ok(ReclaimOutcome::Complete)
    }

    pub(in crate::messages) async fn tick(
        &mut self,
        pool: &PgPool,
        discovery_budget: Duration,
        tick_budget: Duration,
    ) -> ReclaimOutcome {
        let start = Instant::now();
        let wrapped = match timeout_at(start + discovery_budget, self.discover(pool)).await {
            Ok(Ok(wrapped)) => wrapped,
            failure => {
                let reason = match failure {
                    Err(_) | Ok(Err(sqlx::Error::PoolTimedOut)) => "timeout",
                    Ok(Err(error)) if transaction_timed_out(&error) => "timeout",
                    _ => "error",
                };
                tracing::warn!(target: "fukulow", event = "database_failure", operation = "operation_receipts_discovery", reason);
                false
            }
        };
        let outcome = match timeout_at(start + tick_budget, self.reclaim(pool)).await {
            Ok(Ok(outcome)) => outcome,
            _ => ReclaimOutcome::Failed,
        };
        match outcome {
            ReclaimOutcome::Complete => {}
            ReclaimOutcome::BatchTimedOut {
                committed_batches, ..
            } => {
                tracing::warn!(target: "fukulow", event = "receipt_purge_batch_timeout", committed_batches);
            }
            ReclaimOutcome::Failed => {
                tracing::warn!(target: "fukulow", event = "database_failure", operation = "operation_receipts_expiry");
            }
        }
        if wrapped {
            tracing::trace!(
                target: RECEIPT_PURGE_MEASUREMENT_TARGET,
                parent: None,
                event = "receipt_discovery_sweep",
            );
        }
        outcome
    }
}

/// The runtime role calls the maintenance page SECURITY DEFINER for
/// Organization IDs only. Receipt probes and deletes run under scoped RLS.
///
/// Each one-second tick allows 250 ms total, at most 100 ms for 32 discoveries
/// and at most ten 1,000-row delete attempts. Capacity per worker is up to
/// 10,000 rows/s total and 10,000/K rows/s per Organization for K continuously
/// full queues. Each gets a turn every K attempts. For a fixed set of N
/// Organizations, full tick budgets reach
/// a new backlog in at most ceil(N/32) discovery + ceil(N/10) delete ticks.
/// If each nonempty phase completes at least one slot per tick, the bound is
/// 2N ticks. Database stalls and missed ticks can extend elapsed time.
pub async fn purge_periodically(pool: PgPool, shutdown: Shutdown) {
    let mut ticks = tokio::time::interval(Duration::from_secs(1));
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut purge = Purge::default();
    loop {
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => return,
            _ = ticks.tick() => {}
        }
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => return,
            _ = purge.tick(&pool, DISCOVERY_BUDGET, TICK_BUDGET) => {}
        }
    }
}
