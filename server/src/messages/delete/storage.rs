use sqlx::PgConnection;
use uuid::Uuid;

use super::Delete;
use crate::messages::{Message, message_from_row, row::MESSAGE_COLUMNS};

pub(super) async fn tombstone(
    tx: &mut PgConnection,
    request: &Delete,
    generation: Uuid,
    seq: i64,
) -> Result<Message, sqlx::Error> {
    let sql = format!(
        "UPDATE messages SET deleted=true, version=$4 WHERE organization_id=$1 AND channel_id=$2 AND id=$3 \
         AND NOT deleted AND version=$5 RETURNING {}, $6::uuid AS history_generation",
        MESSAGE_COLUMNS.as_str(),
    );
    sqlx::query(&sql)
        .bind(request.organization)
        .bind(request.channel)
        .bind(request.message)
        .bind(seq)
        .bind(request.input.expected_version)
        .bind(generation)
        .try_map(|row| message_from_row(&row))
        .fetch_one(tx)
        .await
}
