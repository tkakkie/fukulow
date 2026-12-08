use std::sync::LazyLock;

use sqlx::PgConnection;

use super::Edit;
use crate::messages::{Message, mentions, reactions::read, row::MESSAGE_COLUMNS};

pub(in crate::messages) const UPDATE_SQL: &str =
    "UPDATE messages SET body=$4, edited_at=clock_timestamp(), version=$5
     WHERE organization_id=$1 AND channel_id=$2 AND id=$3 AND version=$6 AND NOT deleted";

pub(super) async fn overwrite(
    tx: &mut PgConnection,
    request: &Edit,
    version: i64,
) -> Result<(), crate::database::InternalError> {
    let changed = sqlx::query(UPDATE_SQL)
        .bind(request.organization)
        .bind(request.channel)
        .bind(request.message)
        .bind(&request.input.body)
        .bind(version)
        .bind(request.input.expected_version)
        .execute(tx)
        .await?
        .rows_affected();
    if changed != 1 {
        return Err(crate::database::InternalError::Invariant);
    }
    Ok(())
}

pub(in crate::messages) static CURRENT_SQL: LazyLock<String> = LazyLock::new(|| {
    mentions::page_sql(
        &format!(
            "SELECT {}, reactions_version FROM messages
             WHERE organization_id=$1 AND channel_id=$2 AND id=$3",
            MESSAGE_COLUMNS.as_str()
        ),
        "p.seq",
    )
});

pub(super) async fn current(tx: &mut PgConnection, request: &Edit) -> Result<Message, sqlx::Error> {
    let mut message = sqlx::query(CURRENT_SQL.as_str())
        .bind(request.organization)
        .bind(request.channel)
        .bind(request.message)
        .try_map(|row| read::message_with_version(&row))
        .fetch_one(&mut *tx)
        .await?;
    read::hydrate(
        tx,
        request.organization,
        request.member.0,
        std::iter::once(&mut message),
    )
    .await?;
    Ok(message)
}
