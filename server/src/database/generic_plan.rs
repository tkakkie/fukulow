use sqlx::{PgConnection, PgPool};

/// `organization_statement` for a statement that PostgreSQL would re-plan on
/// every execution although planning dominates its run time (#515). One
/// read-only statement snapshot with a transaction-local generic plan: BEGIN and
/// SET LOCAL share one simple-query round trip, and the setting ends with the
/// ROLLBACK.
/// Errors before a confirmed ROLLBACK, and cancellation, discard the connection.
pub(crate) async fn organization_statement_generic<T>(
    pool: &PgPool,
    sql: &str,
    body: impl AsyncFnOnce(&mut PgConnection, &str) -> Result<T, sqlx::Error>,
) -> Result<T, sqlx::Error> {
    let sql = super::organization_statement_sql(sql);
    super::transaction(
        pool,
        super::Access::StatementGeneric,
        super::Discard::Detach,
        |_| false,
        async |connection: &mut PgConnection| body(connection, &sql).await,
    )
    .await
}
