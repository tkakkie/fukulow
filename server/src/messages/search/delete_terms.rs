use sqlx::PgConnection;
use uuid::Uuid;

use super::extractor::Terms;
use crate::messages::Message;

pub(in crate::messages) const INDEX_PLAN_SQL: &str = "SET LOCAL enable_seqscan = off";

pub(in crate::messages) const SQL: &str = "DELETE FROM message_search_terms WHERE organization_id=$1 AND channel_id=$2 \
     AND created_at=$3::text::timestamptz AND message_id=$4 \
     AND term=ANY(ARRAY(SELECT unnest($5::text[])))";

pub(in crate::messages) async fn remove(
    tx: &mut PgConnection,
    organization: Uuid,
    message: &Message,
    terms: &Terms,
) -> Result<(), sqlx::Error> {
    let terms = terms.iter();
    let expected = terms.len();
    if expected == 0 {
        return Ok(());
    }
    // Even small tables must use the lookup key. This is the final write in
    // the transaction, so the planner setting expires at COMMIT or rollback.
    sqlx::query(INDEX_PLAN_SQL).execute(&mut *tx).await?;
    let found = sqlx::query(SQL)
        .bind(organization)
        .bind(message.channel_id)
        .bind(&message.created_at)
        .bind(message.id)
        .bind(terms.collect::<Vec<_>>())
        .execute(tx)
        .await?
        .rows_affected();
    if found != expected as u64 {
        tracing::warn!(
            target: "fukulow",
            event = "search_delete_term_count_mismatch",
            %organization,
            channel = %message.channel_id,
            message = %message.id,
            expected,
            found,
        );
    }
    Ok(())
}
