//! Reconcile bounded batches under the Message writers' Channel barrier.
//!
//! A committed batch only removes keys invalid for the locked body or inserts
//! its absent canonical keys. Releasing the barrier between batches preserves
//! progress without removing any term a concurrent writer still expects.

use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

use super::{
    Changes, Failure, Terms, expected,
    membership::Membership,
    normalize,
    storage::{self, MessageRow, PROBE_BATCH, TermRow},
};

async fn lock_message(
    pool: &PgPool,
    org: Uuid,
    observed: &MessageRow,
) -> Result<(Transaction<'static, Postgres>, MessageRow), Failure> {
    #[cfg(test)]
    super::tests::BEFORE_LOCK.pause(observed.id).await;

    // The repair needs no Member/grant or Channel-row lock. Acquire #135
    // before reading current Message state or using any candidate keys.
    let mut tx = storage::lock(pool, org, observed.channel_id).await?;
    let current = storage::locked_message(&mut tx, org, observed.channel_id, observed.id).await?;
    #[cfg(test)]
    super::tests::AFTER_LOCK.pause(observed.id).await;
    Ok((tx, current))
}

pub(super) async fn remove(
    pool: &PgPool,
    org: Uuid,
    observed: &MessageRow,
    mut obsolete: Vec<TermRow>,
    changes: &mut Changes,
) -> Result<(), Failure> {
    let (mut tx, current) = lock_message(pool, org, observed).await?;
    let mut membership = Membership::default();
    let body = membership.body(&current)?;
    obsolete.retain(|row| row.created_at != current.created_at || !body.contains(&row.term));
    let removed = storage::remove(&mut tx, org, &current, &obsolete).await?;
    #[cfg(test)]
    super::tests::AFTER_DELETE.pause(current.id).await;

    commit(tx, current.id).await?;
    changes.removed += removed;
    changes.batches += u64::from(removed != 0);
    Ok(())
}

pub(super) async fn insert(
    pool: &PgPool,
    org: Uuid,
    observed: &MessageRow,
    changes: &mut Changes,
) -> Result<(), Failure> {
    let mut plan = InsertPlan::default();
    loop {
        let (mut tx, current) = lock_message(pool, org, observed).await?;
        let Some(body) = current.live_body()? else {
            return Ok(());
        };
        plan.refresh(current.version, body)?;
        let Some(terms) = plan.terms.as_ref() else {
            return Err(Failure::InvalidBody);
        };
        let keys: Vec<_> = terms.iter().skip(plan.offset).take(PROBE_BATCH).collect();
        let inserted = storage::insert_missing(&mut tx, org, &current, &keys).await?;
        commit(tx, current.id).await?;
        changes.inserted += inserted;
        changes.batches += u64::from(inserted != 0);
        plan.offset += keys.len();
        if plan.offset == terms.iter().len() {
            return Ok(());
        }

        #[cfg(test)]
        super::tests::AFTER_INSERT_BATCH.pause(current.id).await;
    }
}

#[derive(Default)]
struct InsertPlan {
    version: Option<i64>,
    body: Option<String>,
    terms: Option<Terms>,
    offset: usize,
    versions: usize,
}

impl InsertPlan {
    fn refresh(&mut self, locked_version: i64, locked_body: &str) -> Result<(), Failure> {
        if self.version != Some(locked_version) || self.body.as_deref() != Some(locked_body) {
            // Edits can restore the same body between batches. Also check the
            // body in case damaged data changed without a version increment.
            if self.versions == 4 {
                return Err(Failure::BodyKeepsChanging);
            }
            let normalized = normalize(locked_body, || false).ok_or(Failure::InvalidBody)?;
            self.terms = Some(expected(normalized)?);
            self.version = Some(locked_version);
            self.body = Some(locked_body.to_owned());
            self.offset = 0;
            self.versions += 1;
        }
        Ok(())
    }
}

async fn commit(tx: Transaction<'static, Postgres>, _id: Uuid) -> Result<(), Failure> {
    tx.commit()
        .await
        .map_err(|error| match Failure::from(error) {
            Failure::Connection => Failure::UnconfirmedConnection,
            Failure::Timeout => Failure::CommitUnconfirmed,
            failure => failure,
        })?;
    #[cfg(test)]
    if super::tests::UNCONFIRMED_COMMIT.take(&_id).is_some() {
        return Err(Failure::CommitUnconfirmed);
    }
    Ok(())
}
