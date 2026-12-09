use super::transaction_timed_out;
use crate::observability::RECEIPT_PURGE_MEASUREMENT_TARGET;
use uuid::Uuid;

// D6 needs committed batch outcomes and confirmed empty visits, including idle Organizations.
pub(super) struct Visit {
    organization: Uuid,
    sweep: u64,
    sequence: u64,
    phase: &'static str,
    outcome: &'static str,
}

impl Visit {
    pub(super) fn new(organization: Uuid, sweep: u64, sequence: u64, phase: &'static str) -> Self {
        // The scheduler may drop the in-flight SQL future at its deadline.
        Self {
            organization,
            sweep,
            sequence,
            phase,
            outcome: "timed-out",
        }
    }

    pub(super) fn pending(&mut self) {
        self.outcome = "pending";
    }

    pub(super) fn result<T>(&mut self, result: &Result<T, sqlx::Error>, success: &'static str) {
        self.outcome = match result {
            Ok(_) => success,
            Err(error)
                if transaction_timed_out(error) || matches!(error, sqlx::Error::PoolTimedOut) =>
            {
                "timed-out"
            }
            Err(_) => "failed",
        };
    }
}

impl Drop for Visit {
    fn drop(&mut self) {
        tracing::trace!(
            target: RECEIPT_PURGE_MEASUREMENT_TARGET,
            parent: None,
            event = "receipt_purge_visit",
            organization = %self.organization,
            sweep = self.sweep,
            sequence = self.sequence,
            phase = self.phase,
            outcome = self.outcome,
        );
    }
}
