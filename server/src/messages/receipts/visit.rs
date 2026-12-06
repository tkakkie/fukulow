use crate::observability::RECEIPT_PURGE_MEASUREMENT_TARGET;
use uuid::Uuid;

pub(super) struct Visit {
    organization: Uuid,
    sweep: u64,
    sequence: u64,
    phase: &'static str,
    outcome: &'static str,
}

impl Visit {
    pub(super) fn new(
        organization: Uuid,
        sweep: u64,
        sequence: &mut u64,
        phase: &'static str,
    ) -> Self {
        *sequence += 1;
        // The scheduler may drop the in-flight SQL future at its deadline.
        Self {
            organization,
            sweep,
            sequence: *sequence,
            phase,
            outcome: "timed-out",
        }
    }

    pub(super) fn pending(&mut self) {
        self.outcome = "pending";
    }

    pub(super) fn result<T>(&mut self, result: &Result<T, sqlx::Error>) {
        self.outcome = match result {
            Ok(_) => "success",
            Err(sqlx::Error::PoolTimedOut) => "timed-out",
            Err(error)
                if error
                    .as_database_error()
                    .is_some_and(|error| error.code().as_deref() == Some("25P04")) =>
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn receipt_purge_visit_reports_errors_and_dropped_work() {
        let output = crate::observability::tests::Capture::default();
        tracing::subscriber::with_default(output.receipt_purge_subscriber(), || {
            let mut sequence = 0;
            for error in [
                Some(sqlx::Error::PoolClosed),
                Some(sqlx::Error::PoolTimedOut),
                None,
            ] {
                let mut visit = Visit::new(Uuid::nil(), 1, &mut sequence, "reclaim");
                if let Some(error) = error {
                    visit.result(&Err::<u64, _>(error));
                }
            }
        });
        let events = output.events();
        assert_eq!(events.len(), 3);
        assert_eq!(events[0]["fields"]["outcome"], "failed");
        assert_eq!(events[1]["fields"]["outcome"], "timed-out");
        assert_eq!(events[2]["fields"]["outcome"], "timed-out");
    }
}
