use super::Access;
use sqlx::{PgConnection, PgPool, postgres::PgRow};
use uuid::Uuid;

enum Context {
    Organization(Uuid),
    Account(Uuid),
}

/// One autocommit SELECT, with $1 bound as the Organization UUID. The local
/// setting ends with the statement's implicit transaction. The materialized
/// context must produce a row before the correlated LATERAL read can run;
/// OFFSET 0 prevents flattening away that dependency (a bare CROSS JOIN does not).
/// Callers must consume the complete result, issue no other SQL, and preserve
/// ORDER BY at the outermost level when row order matters. Multi-statement reads
/// must use organization_read_only instead. Errors/cancellation discard the
/// connection rather than trusting an unconfirmed ReadyForQuery/implicit COMMIT.
pub(crate) async fn organization_statement<T>(
    pool: &PgPool,
    sql: &str,
    body: impl AsyncFnOnce(&mut PgConnection, &str) -> Result<T, sqlx::Error>,
) -> Result<T, sqlx::Error> {
    let sql = organization_statement_sql(sql);
    super::detached_query(pool, async |connection: &mut PgConnection| {
        body(connection, &sql).await
    })
    .await
}

/// Also usable inside an owned explicit transaction (e.g. the COMMIT barrier).
/// $1 must be a UUID; all data parameters remain bound by the caller.
pub(crate) fn organization_statement_sql(sql: &str) -> String {
    format!(
        "WITH fukulow_context AS MATERIALIZED (\
         SELECT set_config('fukulow.organization_id', $1::uuid::text, true) AS id) \
         SELECT data.* FROM fukulow_context CROSS JOIN LATERAL (\
         SELECT * FROM ({sql}) scoped WHERE fukulow_context.id IS NOT NULL OFFSET 0) data"
    )
}

/// Set transaction-local scope and timeout before issuing a scalar SELECT in
/// the same simple-query message. The implicit transaction owns both settings.
/// Use only the formatted UUID literal and static SQL in the builder.
pub(crate) async fn organization_statement_with_timeout(
    pool: &PgPool,
    organization: Uuid,
    timeout_ms: u32,
    select: impl FnOnce(&str) -> String,
) -> Result<PgRow, sqlx::Error> {
    let id = format!("'{organization}'");
    let statement = select(&id);
    let sql = format!(
        "SELECT set_config('fukulow.organization_id', {id}, true), \
                set_config('transaction_timeout', '{timeout_ms}', true); {statement}"
    );
    super::detached_query(pool, async |connection: &mut PgConnection| {
        // The settings SELECT returns the first row.
        sqlx::Executor::fetch_all(connection, sql.as_str())
            .await?
            .into_iter()
            .nth(1)
            .ok_or(sqlx::Error::RowNotFound)
    })
    .await
}

/// Commit successful work; roll back body errors. Context never outlives the transaction.
pub async fn organization<T, E>(
    pool: &PgPool,
    organization: Uuid,
    body: impl AsyncFnOnce(&mut PgConnection) -> Result<T, E>,
) -> Result<T, E>
where
    E: From<sqlx::Error>,
{
    organization_confirming_rollback(pool, organization, |_| false, body).await
}

/// Let a cleanup error outrank a body error that promises a confirmed rollback.
pub(crate) async fn organization_confirming_rollback<T, E>(
    pool: &PgPool,
    organization: Uuid,
    confirm_rollback: fn(&E) -> bool,
    body: impl AsyncFnOnce(&mut PgConnection) -> Result<T, E>,
) -> Result<T, E>
where
    E: From<sqlx::Error>,
{
    with_context(
        pool,
        Context::Organization(organization),
        Access::ReadWrite,
        super::Discard::Close,
        confirm_rollback,
        body,
    )
    .await
}

/// Deadline-bound write: unconfirmed cleanup frees the pool slot synchronously.
pub(crate) async fn organization_detached<T, E>(
    pool: &PgPool,
    organization: Uuid,
    body: impl AsyncFnOnce(&mut PgConnection) -> Result<T, E>,
) -> Result<T, E>
where
    E: From<sqlx::Error>,
{
    with_context(
        pool,
        Context::Organization(organization),
        Access::ReadWrite,
        super::Discard::Detach,
        |_| false,
        body,
    )
    .await
}

/// A REPEATABLE READ, READ ONLY snapshot with Organization context.
pub async fn organization_read_only<T, E>(
    pool: &PgPool,
    organization: Uuid,
    body: impl AsyncFnOnce(&mut PgConnection) -> Result<T, E>,
) -> Result<T, E>
where
    E: From<sqlx::Error>,
{
    with_context(
        pool,
        Context::Organization(organization),
        Access::Snapshot,
        super::Discard::Close,
        |_| false,
        body,
    )
    .await
}

/// Deadline-bound snapshot: unconfirmed cleanup frees the pool slot synchronously.
pub(crate) async fn organization_read_only_detached<T, E>(
    pool: &PgPool,
    organization: Uuid,
    body: impl AsyncFnOnce(&mut PgConnection) -> Result<T, E>,
) -> Result<T, E>
where
    E: From<sqlx::Error>,
{
    with_context(
        pool,
        Context::Organization(organization),
        Access::Snapshot,
        super::Discard::Detach,
        |_| false,
        body,
    )
    .await
}

/// Account-only work, without granting an Organization context.
pub async fn account<T, E>(
    pool: &PgPool,
    account: Uuid,
    body: impl AsyncFnOnce(&mut PgConnection) -> Result<T, E>,
) -> Result<T, E>
where
    E: From<sqlx::Error>,
{
    with_context(
        pool,
        Context::Account(account),
        Access::ReadWrite,
        super::Discard::Close,
        |_| false,
        body,
    )
    .await
}

/// A REPEATABLE READ, READ ONLY snapshot for Account-only reads.
pub async fn account_read_only<T, E>(
    pool: &PgPool,
    account: Uuid,
    body: impl AsyncFnOnce(&mut PgConnection) -> Result<T, E>,
) -> Result<T, E>
where
    E: From<sqlx::Error>,
{
    with_context(
        pool,
        Context::Account(account),
        Access::Snapshot,
        super::Discard::Close,
        |_| false,
        body,
    )
    .await
}

async fn with_context<T, E>(
    pool: &PgPool,
    context: Context,
    access: Access,
    discard: super::Discard,
    confirm_rollback: fn(&E) -> bool,
    body: impl AsyncFnOnce(&mut PgConnection) -> Result<T, E>,
) -> Result<T, E>
where
    E: From<sqlx::Error>,
{
    super::transaction(
        pool,
        access,
        discard,
        confirm_rollback,
        async |connection: &mut PgConnection| {
            match context {
                Context::Organization(id) => set_organization(connection, id).await?,
                Context::Account(id) => {
                    sqlx::query("SELECT set_config('fukulow.account_id', $1, true)")
                        .bind(id.to_string())
                        .execute(&mut *connection)
                        .await?;
                }
            }
            body(connection).await
        },
    )
    .await
}

pub(crate) async fn set_organization(
    connection: &mut PgConnection,
    organization: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT set_config('fukulow.organization_id', $1, true)")
        .bind(organization.to_string())
        .execute(connection)
        .await?;
    Ok(())
}
