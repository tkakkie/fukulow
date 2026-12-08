//! Compare Search keys in bounded, repeatable-read snapshots.
//!
//! Send/Reply add a clean Message atomically. Edit fixes changed keys or
//! rolls back, so missing unchanged keys and wrong-date copies can persist.
//! Delete removes the canonical keys; any leftover was already extra.
//! Move changes Topic, and Reaction changes neither body nor lookup key.
//! A writer can insert a valid key behind the term position or a new Message
//! behind the ID position. Damage that persists keeps its original position
//! and is still compared. Damage a writer resolves no longer needs repair.

use std::collections::{BTreeMap, HashMap};

use sqlx::PgPool;
use uuid::Uuid;

use super::{
    Changes, Failure, Report, expected,
    membership::Membership,
    normalize, repair,
    storage::{self, MessageRow, PROBE_BATCH, TermRow},
};

pub(super) async fn run(
    pool: &PgPool,
    org: Uuid,
    changes: Option<&mut Changes>,
) -> Result<Report, Failure> {
    let mut scan = Scan {
        pool,
        org,
        report: Report::default(),
        changes,
    };
    scan.extras().await?;
    scan.missing().await?;
    Ok(scan.report)
}

struct Scan<'a> {
    pool: &'a PgPool,
    org: Uuid,
    report: Report,
    changes: Option<&'a mut Changes>,
}

impl Scan<'_> {
    async fn extras(&mut self) -> Result<(), Failure> {
        let mut after = None;
        let mut membership = Membership::default();
        loop {
            let mut tx = storage::snapshot(self.pool, self.org).await?;
            let rows = storage::terms(&mut tx, self.org, after.as_ref()).await?;
            let Some(last) = rows.last() else { break };
            after = Some(last.clone());
            let mut groups: BTreeMap<Uuid, Vec<TermRow>> = BTreeMap::new();
            for row in rows {
                groups.entry(row.message_id).or_default().push(row);
            }
            let ids: Vec<_> = groups.keys().copied().collect();
            #[cfg(test)]
            super::tests::AFTER_SNAPSHOT.pause(self.org).await;
            let bodies = storage::bodies(&mut tx, self.org, &ids).await;
            let mut bodies = match bodies.map_err(Failure::from) {
                Ok(bodies) => {
                    tx.rollback().await?;
                    Some(
                        bodies
                            .into_iter()
                            .map(|row| (row.id, row))
                            .collect::<HashMap<_, _>>(),
                    )
                }
                Err(error) if error.recoverable() => {
                    // Isolate a failed body read without losing the other
                    // Messages on the page. Each fallback rereads the keys.
                    drop(tx);
                    None
                }
                Err(error) => return Err(error),
            };
            for (id, rows) in groups {
                let observed = match bodies.as_mut() {
                    Some(bodies) => bodies
                        .remove(&id)
                        .map(|body| (body, rows))
                        .ok_or(Failure::InconsistentStorage),
                    None => reread_keys(self.pool, self.org, id, rows).await,
                };
                if let Some((body, rows)) = self.report.failures.record(id, observed)? {
                    let result = self.compare_extras(&mut membership, &body, rows).await;
                    self.report.failures.record(id, result)?;
                }
            }
            #[cfg(test)]
            super::tests::AFTER_EXTRAS_PAGE.pause(self.org).await;
        }
        Ok(())
    }

    async fn compare_extras(
        &mut self,
        membership: &mut Membership,
        body: &MessageRow,
        mut rows: Vec<TermRow>,
    ) -> Result<(), Failure> {
        let current = membership.body(body)?;
        if rows.iter().any(|row| row.channel_id != body.channel_id) {
            return Err(Failure::InconsistentStorage);
        }
        rows.retain(|row| {
            if body.deleted {
                self.report.left_after_delete += 1;
            } else if row.created_at != body.created_at {
                self.report.extra += 1;
                self.report.wrong_created_at += 1;
            } else if !current.contains(&row.term) {
                self.report.extra += 1;
            } else {
                return false;
            }
            true
        });
        if let Some(changes) = self.changes.as_deref_mut()
            && !rows.is_empty()
        {
            repair::remove(self.pool, self.org, body, rows, changes).await?;
        }
        Ok(())
    }

    async fn missing(&mut self) -> Result<(), Failure> {
        let mut after = None;
        loop {
            let mut tx = storage::snapshot(self.pool, self.org).await?;
            let ids = storage::message_ids(&mut tx, self.org, after).await?;
            tx.rollback().await?;
            let Some(last) = ids.last() else { break };
            after = Some(*last);
            for id in ids {
                self.report.messages_scanned += 1;
                let result = self.compare_missing(id).await;
                self.report.failures.record(id, result)?;
                #[cfg(test)]
                super::tests::AFTER_MISSING_MESSAGE.pause(id).await;
            }
        }
        Ok(())
    }

    async fn compare_missing(&mut self, id: Uuid) -> Result<(), Failure> {
        let mut tx = storage::snapshot(self.pool, self.org).await?;
        let message = one_message(&mut tx, self.org, id).await?;
        // Even at maximum expansion all chunks see this one version of
        // the Message and its keys, in this one repeatable-read snapshot.
        let mut missing = 0;
        if let Some(body) = message.live_body()? {
            let terms = expected(normalize(body, || false).ok_or(Failure::InvalidBody)?)?;
            let mut terms = terms.iter();
            loop {
                let keys: Vec<_> = terms.by_ref().take(PROBE_BATCH).collect();
                if keys.is_empty() {
                    break;
                }
                missing += storage::count_missing(&mut tx, self.org, &message, &keys).await?;
            }
        }
        tx.rollback().await?;
        self.report.missing += missing;
        if missing != 0
            && let Some(changes) = self.changes.as_deref_mut()
        {
            repair::insert(self.pool, self.org, &message, changes).await?;
        }
        Ok(())
    }
}

async fn one_message(
    tx: &mut sqlx::PgConnection,
    org: Uuid,
    id: Uuid,
) -> Result<MessageRow, Failure> {
    storage::bodies(tx, org, &[id])
        .await?
        .pop()
        .ok_or(Failure::InconsistentStorage)
}

async fn reread_keys(
    pool: &PgPool,
    org: Uuid,
    id: Uuid,
    mut rows: Vec<TermRow>,
) -> Result<(MessageRow, Vec<TermRow>), Failure> {
    let mut tx = storage::snapshot(pool, org).await?;
    let message = one_message(&mut tx, org, id).await?;
    let existing = storage::term_tids(&mut tx, org, &message, &rows).await?;
    tx.rollback().await?;
    let mut existing = existing.into_iter();
    rows.retain(|_| existing.next().flatten().is_some());
    Ok((message, rows))
}
