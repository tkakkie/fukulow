use sqlx::{PgConnection, PgPool};

/// The caller must consume the complete result, including implicit commit, on success.
pub(crate) async fn detached_query<T>(
    pool: &PgPool,
    body: impl AsyncFnOnce(&mut PgConnection) -> Result<T, sqlx::Error>,
) -> Result<T, sqlx::Error> {
    let mut checkout = Some(super::acquire(pool).await?);
    let mut guard = TransactionConnection::new(&mut checkout, Discard::Detach);
    let result = body(guard.connection()?).await?;
    guard.finish();
    Ok(result)
}

pub async fn read_only<T, E>(
    pool: &PgPool,
    body: impl AsyncFnOnce(&mut PgConnection) -> Result<T, E>,
) -> Result<T, E>
where
    E: From<sqlx::Error>,
{
    transaction(pool, Access::Snapshot, Discard::Close, |_| false, body).await
}

/// Use only for deployment-wide data exempt from Organization scoping.
pub(crate) async fn deployment_transaction<T>(
    pool: &PgPool,
    body: impl AsyncFnOnce(&mut PgConnection) -> Result<T, sqlx::Error>,
) -> Result<T, sqlx::Error> {
    transaction(pool, Access::ReadWrite, Discard::Detach, |_| false, body).await
}

pub(super) enum Access {
    ReadWrite,
    Snapshot,
    StatementGeneric,
}

impl Access {
    fn begin_statement(&self) -> &'static str {
        match self {
            Self::ReadWrite => "BEGIN",
            Self::Snapshot => "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
            // READ COMMITTED takes the snapshot at execution. REPEATABLE READ
            // could fix it at Parse on a cache miss, missing a revocation
            // committed between Parse and Execute.
            Self::StatementGeneric => {
                "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY; \
                 SET LOCAL plan_cache_mode = force_generic_plan"
            }
        }
    }
}

pub(super) enum Discard {
    Close,
    Detach,
}

pub(super) async fn transaction<T, E>(
    pool: &PgPool,
    access: Access,
    discard: Discard,
    confirm_rollback: fn(&E) -> bool,
    body: impl AsyncFnOnce(&mut PgConnection) -> Result<T, E>,
) -> Result<T, E>
where
    E: From<sqlx::Error>,
{
    let mut checkout = Some(super::acquire(pool).await?);
    TransactionConnection::new(&mut checkout, discard)
        .run(access, confirm_rollback, body)
        .await
}

pub(super) struct TransactionConnection<'a> {
    checkout: &'a mut Option<super::Checkout>,
    finished: bool,
    discard: Discard,
}

impl<'a> TransactionConnection<'a> {
    pub(super) fn new(checkout: &'a mut Option<super::Checkout>, discard: Discard) -> Self {
        Self {
            checkout,
            finished: false,
            discard,
        }
    }

    pub(super) fn connection(&mut self) -> Result<&mut PgConnection, sqlx::Error> {
        self.checkout
            .as_deref_mut()
            .ok_or_else(|| sqlx::Error::Protocol("checkout has been discarded".into()))
    }

    pub(super) fn finish(&mut self) {
        self.finished = true;
    }

    pub(super) async fn run<T, E>(
        &mut self,
        access: Access,
        confirm_rollback: fn(&E) -> bool,
        body: impl AsyncFnOnce(&mut PgConnection) -> Result<T, E>,
    ) -> Result<T, E>
    where
        E: From<sqlx::Error>,
    {
        let connection = self.connection()?;
        // SQLx 0.8.6 records transaction depth only after BEGIN's response, so its
        // rollback-on-drop cannot recover a BEGIN cancelled before that response.
        sqlx::Executor::execute(&mut *connection, access.begin_statement()).await?;
        let result = body(connection).await;
        // Read-only modes always roll back; writes commit only a successful body.
        let end = if matches!(access, Access::ReadWrite) && result.is_ok() {
            "COMMIT"
        } else {
            "ROLLBACK"
        };
        let finished = sqlx::Executor::execute(connection, end).await;
        self.finished = finished.is_ok();
        // Preserve body errors unless the caller requires a confirmed rollback for
        // that error. The armed guard discards the connection on cleanup failure.
        match (result, finished) {
            (Err(body), Err(cleanup)) if confirm_rollback(&body) => Err(cleanup.into()),
            (Err(body), _) => Err(body),
            (Ok(value), finished) => {
                finished?;
                Ok(value)
            }
        }
    }
}

impl Drop for TransactionConnection<'_> {
    fn drop(&mut self) {
        if !self.finished
            && let Some(mut connection) = self.checkout.take()
        {
            match self.discard {
                Discard::Close => connection.close_on_drop(),
                // SQLx graceful close can retain the permit for five seconds.
                // Deadline-bound workers must free it synchronously instead.
                Discard::Detach => drop(connection.detach()),
            }
        }
    }
}
