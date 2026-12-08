//! Verify or reconcile one Organization's durable Search terms.

mod membership;
mod repair;
mod scan;
mod storage;

#[cfg(test)]
mod tests;

use sqlx::PgPool;
use uuid::Uuid;

use super::search::{
    extractor::{Terms, normalize},
    writer_database,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    IncompatibleDatabase,
    UnknownOrganization,
    InconsistentStorage,
    InvalidBody,
    Database,
    Connection,
    Timeout,
    CommitUnconfirmed,
    UnconfirmedConnection,
    BodyKeepsChanging,
}

impl Failure {
    fn recoverable(self) -> bool {
        matches!(
            self,
            Self::InconsistentStorage
                | Self::InvalidBody
                | Self::Database
                | Self::Timeout
                | Self::CommitUnconfirmed
                | Self::BodyKeepsChanging
        )
    }
}

impl From<sqlx::Error> for Failure {
    fn from(error: sqlx::Error) -> Self {
        match error {
            sqlx::Error::Database(error) => match error.code().as_deref() {
                Some("55P03" | "57014" | "25P03" | "25P04" | "40P01") => Self::Timeout,
                Some("57P01" | "57P02" | "57P03") => Self::Connection,
                Some(code) if code.starts_with("08") => Self::Connection,
                Some(code)
                    if ["0A", "28", "3D", "3F", "42"]
                        .iter()
                        .any(|prefix| code.starts_with(prefix)) =>
                {
                    Self::IncompatibleDatabase
                }
                _ => Self::Database,
            },
            sqlx::Error::RowNotFound => Self::InconsistentStorage,
            sqlx::Error::ColumnNotFound(_) | sqlx::Error::ColumnDecode { .. } => {
                Self::IncompatibleDatabase
            }
            _ => Self::Connection,
        }
    }
}

const FAILURE_SAMPLES: usize = 20;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Failures {
    pub total: u64,
    pub samples: Vec<(Uuid, Failure)>,
}

impl Failures {
    fn record<T>(&mut self, id: Uuid, result: Result<T, Failure>) -> Result<Option<T>, Failure> {
        match result {
            Ok(value) => Ok(Some(value)),
            Err(error) if error.recoverable() => {
                self.total += 1;
                if self.samples.len() < FAILURE_SAMPLES {
                    self.samples.push((id, error));
                }
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    pub messages_scanned: u64,
    pub extra: u64,
    pub wrong_created_at: u64,
    pub missing: u64,
    pub left_after_delete: u64,
    pub failures: Failures,
}

impl Report {
    pub fn consistent(&self) -> bool {
        self.failures.total == 0
            && self.extra == 0
            && self.missing == 0
            && self.left_after_delete == 0
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Changes {
    pub batches: u64,
    pub removed: u64,
    pub inserted: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RepairOutcome {
    Verified {
        changes: Changes,
        failures: Failures,
        report: Report,
    },
    CommitUnconfirmed {
        verification: Result<Report, Failure>,
    },
}

async fn preflight(pool: &PgPool, org: Uuid) -> Result<(), Failure> {
    let mut tx = storage::snapshot(pool, org).await?;
    writer_database::check_metadata(&mut tx)
        .await
        .map_err(|_| Failure::IncompatibleDatabase)?;
    writer_database::check(&mut tx)
        .await
        .map_err(|_| Failure::IncompatibleDatabase)?;
    match crate::auth::organizations::generation(&mut tx, org).await {
        Ok(_) => {}
        Err(sqlx::Error::RowNotFound) => return Err(Failure::UnknownOrganization),
        Err(error) => return Err(error.into()),
    }
    tx.rollback().await?;
    Ok(())
}

pub async fn verify(pool: &PgPool, organization: Uuid) -> Result<Report, Failure> {
    preflight(pool, organization).await?;
    scan::run(pool, organization, None).await
}

pub async fn repair(pool: &PgPool, organization: Uuid) -> Result<RepairOutcome, Failure> {
    preflight(pool, organization).await?;
    let mut changes = Changes::default();
    match scan::run(pool, organization, Some(&mut changes)).await {
        Ok(initial) => {
            #[cfg(test)]
            tests::BEFORE_FINAL_VERIFY.pause(organization).await;
            let report = scan::run(pool, organization, None).await?;
            Ok(RepairOutcome::Verified {
                changes,
                failures: initial.failures,
                report,
            })
        }
        Err(Failure::UnconfirmedConnection) => Ok(RepairOutcome::CommitUnconfirmed {
            verification: verify(pool, organization).await,
        }),
        Err(error) => Err(error),
    }
}

fn expected(normalized: String) -> Result<Terms, Failure> {
    Terms::new(normalized, || false).ok_or(Failure::InvalidBody)
}
