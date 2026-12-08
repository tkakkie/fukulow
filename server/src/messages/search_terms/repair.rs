//! Reconcile one Message under the same Channel barrier as Message writers.

use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

use super::{
    Changes, Failure, Terms, expected,
    storage::{self, MessageRow, TermRow, WRITE_PAGE},
};

pub(super) struct MessageRepair {
    tx: Transaction<'static, Postgres>,
    org: Uuid,
    current: MessageRow,
    expected: Option<Terms>,
    obsolete: Vec<TermRow>,
    removed: u64,
}

impl MessageRepair {
    pub(super) async fn open(
        pool: &PgPool,
        org: Uuid,
        observed: &MessageRow,
    ) -> Result<Self, Failure> {
        #[cfg(test)]
        super::tests::BEFORE_LOCK.pause(observed.id).await;

        // No Member/grant or Channel row state is needed. #135 must precede
        // the fresh Message read and every Search term write.
        let mut tx = storage::lock(pool, org, observed.channel_id).await?;
        let current =
            storage::locked_message(&mut tx, org, observed.channel_id, observed.id).await?;
        let expected = expected(&current)?;
        #[cfg(test)]
        super::tests::AFTER_LOCK.pause(observed.id).await;
        Ok(Self {
            tx,
            org,
            current,
            expected,
            obsolete: Vec::new(),
            removed: 0,
        })
    }

    pub(super) async fn remove(&mut self, candidate: TermRow) -> Result<(), Failure> {
        // The snapshot supplies candidate keys; only the locked body authorizes removal.
        if candidate.created_at != self.current.created_at
            || !self
                .expected
                .as_ref()
                .is_some_and(|terms| terms.find(&candidate.term).is_some())
        {
            self.obsolete.push(candidate);
            if self.obsolete.len() == WRITE_PAGE {
                self.flush().await?;
            }
        }
        Ok(())
    }

    async fn flush(&mut self) -> Result<(), Failure> {
        if !self.obsolete.is_empty() {
            self.removed +=
                storage::remove(&mut self.tx, self.org, &self.current, &self.obsolete).await?;
            self.obsolete.clear();
        }
        Ok(())
    }

    pub(super) async fn finish(mut self) -> Result<Changes, Failure> {
        self.flush().await?;
        #[cfg(test)]
        super::tests::AFTER_DELETE.pause(self.current.id).await;

        let mut expected = self.expected.iter().flat_map(|terms| terms.iter());
        let mut inserted = 0;
        loop {
            let batch: Vec<_> = expected.by_ref().take(WRITE_PAGE).collect();
            if batch.is_empty() {
                break;
            }
            inserted +=
                storage::insert_missing(&mut self.tx, self.org, &self.current, &batch).await?;
        }

        #[cfg(test)]
        let unconfirmed = super::tests::UNCONFIRMED_COMMIT
            .take(&self.current.id)
            .is_some();
        self.tx
            .commit()
            .await
            .map_err(|_| Failure::CommitUnconfirmed)?;
        #[cfg(test)]
        if unconfirmed {
            return Err(Failure::CommitUnconfirmed);
        }

        Ok(Changes {
            messages: u64::from(self.removed != 0 || inserted != 0),
            removed: self.removed,
            inserted,
        })
    }
}
