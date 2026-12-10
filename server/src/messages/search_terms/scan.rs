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
    Changes, Failure, Report, Terms, expected,
    membership::Membership,
    normalize, repair,
    storage::{self, MessageRow, PROBE_BATCH, TermRow},
};

pub(super) async fn run(
    pool: &PgPool,
    org: Uuid,
    report: &mut Report,
    changes: Option<&mut Changes>,
) -> Result<(), Failure> {
    let mut scan = Scan {
        pool,
        org,
        report,
        changes,
    };
    scan.extras().await?;
    scan.missing().await
}

struct Scan<'a> {
    pool: &'a PgPool,
    org: Uuid,
    report: &'a mut Report,
    changes: Option<&'a mut Changes>,
}

impl Scan<'_> {
    async fn read_page<T, F: Future<Output = Result<T, Failure>>>(
        &self,
        mut read: impl FnMut() -> F,
    ) -> Result<T, Failure> {
        for _ in 0..2 {
            match read().await {
                Err(Failure::Timeout) => {
                    #[cfg(test)]
                    super::tests::PAGE_RETRY.pause(self.org).await;
                }
                result => return result,
            }
        }
        read().await
    }

    async fn extras(&mut self) -> Result<(), Failure> {
        let (pool, org) = (self.pool, self.org);
        let mut after = None;
        let mut membership = Membership::default();
        loop {
            let cursor = after.as_ref();
            let (mut tx, rows) = self
                .read_page(|| async move {
                    let mut tx = storage::snapshot(pool, org).await?;
                    let rows = storage::terms(&mut tx, org, cursor).await?;
                    Ok((tx, rows))
                })
                .await?;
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
            let ids = self.read_message_ids(after).await?;
            let Some(last) = ids.last() else { break };
            after = Some(*last);
            self.compare_missing_page(&ids).await?;
        }
        Ok(())
    }

    async fn read_message_ids(&self, after: Option<Uuid>) -> Result<Vec<Uuid>, Failure> {
        let (pool, org) = (self.pool, self.org);
        self.read_page(|| async move {
            let mut tx = storage::snapshot(pool, org).await?;
            let ids = storage::message_ids(&mut tx, org, after).await?;
            tx.rollback().await?;
            Ok(ids)
        })
        .await
    }

    async fn compare_missing_page(&mut self, ids: &[Uuid]) -> Result<(), Failure> {
        let mut pending = vec![ids];
        while let Some(batch) = pending.pop() {
            match batch {
                [] | [_] => self.compare_missing_serial(batch).await?,
                _ => match observe_missing(self.pool, self.org, batch).await {
                    Ok(observed) => {
                        for (&id, result) in batch.iter().zip(observed) {
                            self.record_missing(id, result).await?;
                        }
                    }
                    Err(error) if error.recoverable() => {
                        let (left, right) = batch.split_at(batch.len() / 2);
                        pending.push(right);
                        pending.push(left);
                    }
                    // The batch only reads a snapshot that rolls back, so replay is safe.
                    Err(_) => self.compare_missing_serial(batch).await?,
                },
            }
        }
        Ok(())
    }

    async fn compare_missing_serial(&mut self, ids: &[Uuid]) -> Result<(), Failure> {
        for &id in ids {
            let observed = self.compare_missing(id).await;
            self.record_missing(id, observed).await?;
        }
        Ok(())
    }

    async fn compare_missing(&self, id: Uuid) -> Result<(MessageRow, u64), Failure> {
        let mut tx = storage::snapshot(self.pool, self.org).await?;
        let message = one_message(&mut tx, self.org, id).await?;
        // Even at maximum expansion all chunks see this one version of
        // the Message and its keys, in this one repeatable-read snapshot.
        let mut missing = 0;
        if let Some(terms) = message_terms(&message)? {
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
        Ok((message, missing))
    }

    async fn record_missing(
        &mut self,
        id: Uuid,
        observed: Result<(MessageRow, u64), Failure>,
    ) -> Result<(), Failure> {
        self.report.messages_scanned += 1;
        if let Some((message, missing)) = self.report.failures.record(id, observed)? {
            self.report.missing += missing;
            if missing != 0
                && let Some(changes) = self.changes.as_deref_mut()
            {
                let result = repair::insert(self.pool, self.org, &message, changes).await;
                self.report.failures.record(id, result)?;
            }
        }
        #[cfg(test)]
        super::tests::AFTER_MISSING_MESSAGE.pause(id).await;
        Ok(())
    }
}

fn message_terms(message: &MessageRow) -> Result<Option<Terms>, Failure> {
    message
        .live_body()?
        .map(|body| expected(normalize(body, || false).ok_or(Failure::InvalidBody)?))
        .transpose()
}

async fn observe_missing(
    pool: &PgPool,
    org: Uuid,
    ids: &[Uuid],
) -> Result<Vec<Result<(MessageRow, u64), Failure>>, Failure> {
    let mut tx = storage::snapshot(pool, org).await?;
    let bodies = storage::bodies(&mut tx, org, ids).await?;
    let mut results = HashMap::with_capacity(bodies.len());
    let mut counts = HashMap::new();
    let mut keys = Vec::with_capacity(PROBE_BATCH);
    for message in &bodies {
        let terms = match message_terms(message) {
            Ok(terms) => terms,
            Err(error) => {
                results.insert(message.id, Err(error));
                continue;
            }
        };
        if let Some(terms) = terms {
            for term in terms.iter() {
                keys.push((message, term.to_owned()));
                if keys.len() == PROBE_BATCH {
                    add_missing_counts(&mut tx, org, &mut keys, &mut counts).await?;
                }
            }
        }
    }
    add_missing_counts(&mut tx, org, &mut keys, &mut counts).await?;
    tx.rollback().await?;
    for message in bodies {
        let id = message.id;
        results
            .entry(id)
            .or_insert_with(|| Ok((message, counts.remove(&id).unwrap_or(0))));
    }
    Ok(ids
        .iter()
        .map(|id| {
            results
                .remove(id)
                .unwrap_or(Err(Failure::InconsistentStorage))
        })
        .collect())
}

async fn add_missing_counts(
    tx: &mut sqlx::PgConnection,
    org: Uuid,
    keys: &mut Vec<(&MessageRow, String)>,
    counts: &mut HashMap<Uuid, u64>,
) -> Result<(), Failure> {
    if !keys.is_empty() {
        for (id, count) in storage::count_missing_batch(tx, org, keys).await? {
            *counts.entry(id).or_default() += count as u64;
        }
        keys.clear();
    }
    Ok(())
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

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    pub(in crate::messages::search_terms) async fn run_serial(
        pool: &PgPool,
        org: Uuid,
        report: &mut Report,
        changes: Option<&mut Changes>,
    ) -> Result<(), Failure> {
        let mut scan = Scan {
            pool,
            org,
            report,
            changes,
        };
        scan.extras().await?;
        let mut after = None;
        loop {
            let ids = scan.read_message_ids(after).await?;
            let Some(last) = ids.last() else { break };
            after = Some(*last);
            scan.compare_missing_serial(&ids).await?;
        }
        Ok(())
    }

    pub(in crate::messages::search_terms) async fn run_missing_page(
        pool: &PgPool,
        org: Uuid,
        ids: &[Uuid],
        report: &mut Report,
    ) -> Result<(), Failure> {
        Scan {
            pool,
            org,
            report,
            changes: None,
        }
        .compare_missing_page(ids)
        .await
    }

    #[tokio::test]
    async fn search_term_pages_retry_only_timeouts_up_to_three_attempts() {
        let pool = PgPool::connect_lazy("postgres://localhost/unused").unwrap();
        let scan = Scan {
            pool: &pool,
            org: Uuid::new_v4(),
            report: &mut Report::default(),
            changes: None,
        };
        for (failure, expected_attempts) in [
            (Failure::Timeout, 3),
            (Failure::Connection, 1),
            (Failure::Database, 1),
        ] {
            let mut attempts = 0;
            let result = scan
                .read_page(|| {
                    attempts += 1;
                    std::future::ready(Err::<(), _>(failure))
                })
                .await;
            assert_eq!(result, Err(failure));
            assert_eq!(attempts, expected_attempts);
        }
    }
}
