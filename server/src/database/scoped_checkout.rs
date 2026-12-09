use super::{
    Access, Checkout, Discard, organization_statement_sql, set_organization,
    transaction::TransactionConnection,
};
use sqlx::{Connection, PgConnection, PgPool, Postgres, postgres::PgArguments, query::Query};
use uuid::Uuid;

/// One measured checkout for consecutive operations with transaction-local Organization scope.
/// An unconfirmed operation discards the connection and makes the checkout unusable.
pub struct ScopedCheckout {
    checkout: Option<Checkout>,
}

impl ScopedCheckout {
    pub async fn acquire(pool: &PgPool) -> Result<Self, sqlx::Error> {
        Ok(Self {
            checkout: Some(super::acquire(pool).await?),
        })
    }

    pub(crate) async fn acquire_send_preflight(pool: &PgPool) -> Result<Self, sqlx::Error> {
        Ok(Self {
            checkout: Some(super::acquire_from(pool, super::PoolKind::SendPreflight).await?),
        })
    }

    /// Run one autocommit SELECT. The query already has the Organization UUID bound as $1.
    /// The body must execute only this query and consume its result.
    pub async fn statement<T>(
        &mut self,
        organization: Uuid,
        sql: &str,
        body: impl AsyncFnOnce(
            &mut PgConnection,
            Query<'_, Postgres, PgArguments>,
        ) -> Result<T, sqlx::Error>,
    ) -> Result<T, sqlx::Error> {
        let mut guard = TransactionConnection::new(&mut self.checkout, Discard::Detach);
        let connection = guard.connection()?;
        let sql = organization_statement_sql(sql);
        let value = body(connection, sqlx::query(&sql).bind(organization)).await?;
        // A body can finish reading rows before PostgreSQL sends ReadyForQuery.
        // SQLx's PostgreSQL flush drains that response without another round trip.
        connection.flush().await?;
        guard.finish();
        Ok(value)
    }

    /// Run a REPEATABLE READ, READ ONLY snapshot with Organization context.
    /// A confirmed rollback allows reuse even when the body returned an error.
    pub async fn read_only<T, E>(
        &mut self,
        organization: Uuid,
        body: impl AsyncFnOnce(&mut PgConnection) -> Result<T, E>,
    ) -> Result<T, E>
    where
        E: From<sqlx::Error>,
    {
        TransactionConnection::new(&mut self.checkout, Discard::Detach)
            .run(
                Access::Snapshot,
                |_| false,
                async |connection: &mut PgConnection| {
                    set_organization(connection, organization).await?;
                    body(connection).await
                },
            )
            .await
    }
}

#[cfg(test)]
mod tests;
