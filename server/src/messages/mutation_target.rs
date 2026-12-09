use sqlx::{PgConnection, Row, postgres::PgRow};
use uuid::Uuid;

use crate::{
    auth::organizations::GENERATION_SQL,
    messages::{Message, MessageError, message_from_row, receipts, row::MESSAGE_COLUMNS},
};

pub(super) struct Snapshot {
    pub(super) sender: Uuid,
    pub(super) generation: Uuid,
    pub(super) version: i64,
    pub(super) deleted: bool,
    pub(super) receipt: receipts::Resolution,
    row: PgRow,
}

impl Snapshot {
    pub(super) fn body(&self) -> Result<String, sqlx::Error> {
        self.row.try_get("body")
    }

    pub(super) fn message(&self) -> Result<Message, sqlx::Error> {
        message_from_row(&self.row)
    }
}

pub(super) async fn snapshot(
    tx: &mut PgConnection,
    organization: Uuid,
    operation: &receipts::Operation,
) -> Result<Snapshot, MessageError> {
    let sql = format!(
        "SELECT {columns}, ({GENERATION_SQL}) AS history_generation, r.* \
         FROM messages m LEFT JOIN ({receipt}) r ON true \
         WHERE m.organization_id=$1 AND m.channel_id=$6 AND m.id=$7",
        columns = MESSAGE_COLUMNS.as_str(),
        receipt = receipts::RESOLVE_SQL,
    );
    let row = sqlx::query(&sql)
        .bind(organization)
        .bind(operation.actor)
        .bind(operation.operation_id)
        .bind(receipts::LIFETIME)
        .bind(operation.kind.as_str())
        .bind(operation.channel)
        .bind(operation.target)
        .bind(operation.intent.as_slice())
        .fetch_optional(tx)
        .await?
        .ok_or(MessageError::NotFound)?;
    Ok(Snapshot {
        sender: row.try_get("sender")?,
        generation: row.try_get("history_generation")?,
        version: row.try_get("version")?,
        deleted: row.try_get("deleted")?,
        receipt: receipts::read_resolution(&row)?,
        row,
    })
}
