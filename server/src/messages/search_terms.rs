//! Verify or reconcile one Organization's durable Search terms.
//!
//! The snapshot covers both sides of the comparison. Later Send/Reply inserts
//! and Edit/Delete changes commit body and term changes together. They cannot
//! introduce discrepancies into clean state. An inconsistency they preserve
//! was already present at the snapshot. Repair verifies from a fresh snapshot.

mod repair;
mod scan;
mod storage;

#[cfg(test)]
mod tests;

use sqlx::PgPool;
use uuid::Uuid;

use super::search::{
    extractor::{Terms, normalize},
    validate_writer_metadata, validate_writer_parity,
};

#[derive(Debug, PartialEq, Eq)]
pub enum Failure {
    IncompatibleDatabase,
    UnknownOrganization,
    InconsistentStorage,
    Database,
    Timeout,
    CommitUnconfirmed,
}

impl From<sqlx::Error> for Failure {
    fn from(error: sqlx::Error) -> Self {
        match error
            .as_database_error()
            .and_then(|error| error.code())
            .as_deref()
        {
            Some("55P03" | "57014" | "25P03" | "25P04" | "40P01") => Self::Timeout,
            _ => Self::Database,
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    pub messages_scanned: u64,
    pub messages_affected: u64,
    pub extra: u64,
    pub wrong_created_at: u64,
    pub missing: u64,
    pub left_after_delete: u64,
}

impl Report {
    pub fn consistent(&self) -> bool {
        self.messages_affected == 0
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Changes {
    pub messages: u64,
    pub removed: u64,
    pub inserted: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RepairOutcome {
    Verified {
        changes: Changes,
        report: Report,
    },
    CommitUnconfirmed {
        verification: Result<Report, Failure>,
    },
}

async fn preflight(pool: &PgPool) -> Result<(), Failure> {
    validate_writer_metadata(pool)
        .await
        .map_err(|_| Failure::IncompatibleDatabase)?;
    validate_writer_parity(pool)
        .await
        .map_err(|_| Failure::IncompatibleDatabase)
}

pub async fn verify(pool: &PgPool, organization: Uuid) -> Result<Report, Failure> {
    preflight(pool).await?;
    scan::run(pool, organization, None).await
}

pub async fn repair(pool: &PgPool, organization: Uuid) -> Result<RepairOutcome, Failure> {
    preflight(pool).await?;
    let mut changes = Changes::default();
    let result = scan::run(pool, organization, Some(&mut changes)).await;
    match result {
        Ok(_) => {
            #[cfg(test)]
            tests::BEFORE_FINAL_VERIFY.pause(organization).await;
            let report = verify(pool, organization).await?;
            Ok(RepairOutcome::Verified { changes, report })
        }
        Err(Failure::CommitUnconfirmed) => Ok(RepairOutcome::CommitUnconfirmed {
            verification: verify(pool, organization).await,
        }),
        Err(error) => Err(error),
    }
}

fn expected(message: &storage::MessageRow) -> Result<Option<Terms>, Failure> {
    if message.deleted {
        return Ok(None);
    }
    let body = message
        .body
        .as_deref()
        .ok_or(Failure::InconsistentStorage)?;
    let normalized = normalize(body, || false).ok_or(Failure::InconsistentStorage)?;
    Ok(Some(
        Terms::new(normalized, || false).ok_or(Failure::InconsistentStorage)?,
    ))
}
