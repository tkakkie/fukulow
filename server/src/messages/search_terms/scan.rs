//! Compare Message bodies and term keys inside a single read-only snapshot.

use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::{
    Changes, Failure, Report, expected,
    repair::MessageRepair,
    storage::{self, MessageRow, TermRow},
};

pub(super) async fn run(
    pool: &PgPool,
    org: Uuid,
    changes: Option<&mut Changes>,
) -> Result<Report, Failure> {
    let mut tx = storage::snapshot(pool, org).await?;
    storage::declare_terms(&mut tx, org).await?;
    let mut scan = Scan {
        pool,
        org,
        report: Report::default(),
        changes,
        terms: TermStream {
            page: Vec::new().into_iter(),
            next: None,
            exhausted: false,
        },
    };
    scan.terms.advance(&mut tx).await?;
    #[cfg(test)]
    super::tests::AFTER_SNAPSHOT.pause(org).await;

    let mut after = None;
    loop {
        let page = storage::messages(&mut tx, org, after).await?;
        let Some(last) = page.last() else { break };
        after = Some(last.id);
        for message in page {
            scan.compare(&mut tx, message).await?;
        }
    }
    if scan.terms.next.is_some() {
        return Err(Failure::InconsistentStorage);
    }
    tx.rollback().await?;
    Ok(scan.report)
}

struct TermStream {
    page: std::vec::IntoIter<TermRow>,
    next: Option<TermRow>,
    exhausted: bool,
}

impl TermStream {
    async fn advance(&mut self, tx: &mut PgConnection) -> Result<(), Failure> {
        self.next = self.page.next();
        if self.next.is_none() && !self.exhausted {
            self.page = storage::terms(tx).await?.into_iter();
            self.exhausted = self.page.len() < storage::TERM_PAGE as usize;
            self.next = self.page.next();
        }
        Ok(())
    }
}

struct Scan<'a> {
    pool: &'a PgPool,
    org: Uuid,
    report: Report,
    changes: Option<&'a mut Changes>,
    terms: TermStream,
}

impl Scan<'_> {
    async fn compare(&mut self, tx: &mut PgConnection, message: MessageRow) -> Result<(), Failure> {
        let terms = expected(&message)?;
        let mut seen = vec![false; terms.as_ref().map_or(0, |terms| terms.iter().len())];
        let mut repair = None;
        let mut affected = false;
        self.report.messages_scanned += 1;

        while self
            .terms
            .next
            .as_ref()
            .is_some_and(|row| row.message_id <= message.id)
        {
            let row = self.terms.next.take().ok_or(Failure::InconsistentStorage)?;
            if row.message_id != message.id || row.channel_id != message.channel_id {
                return Err(Failure::InconsistentStorage);
            }
            if message.deleted {
                self.report.left_after_delete += 1;
            } else if row.created_at != message.created_at {
                self.report.extra += 1;
                self.report.wrong_created_at += 1;
            } else if let Some(index) = terms.as_ref().and_then(|terms| terms.find(&row.term)) {
                seen[index] = true;
                self.terms.advance(tx).await?;
                continue;
            } else {
                self.report.extra += 1;
            }
            affected = true;
            if self.changes.is_some() {
                self.writer(&mut repair, &message)
                    .await?
                    .remove(row)
                    .await?;
            }
            self.terms.advance(tx).await?;
        }

        let missing = seen.iter().filter(|found| !**found).count() as u64;
        self.report.missing += missing;
        self.report.messages_affected += u64::from(affected || missing != 0);
        if let Some(changes) = self.changes.as_deref_mut()
            && (affected || missing != 0)
        {
            let writer = match repair {
                Some(writer) => writer,
                None => MessageRepair::open(self.pool, self.org, &message).await?,
            };
            let done = writer.finish().await?;
            changes.messages += done.messages;
            changes.removed += done.removed;
            changes.inserted += done.inserted;
        }
        Ok(())
    }

    async fn writer<'a>(
        &self,
        writer: &'a mut Option<MessageRepair>,
        message: &MessageRow,
    ) -> Result<&'a mut MessageRepair, Failure> {
        if writer.is_none() {
            *writer = Some(MessageRepair::open(self.pool, self.org, message).await?);
        }
        writer.as_mut().ok_or(Failure::InconsistentStorage)
    }
}
