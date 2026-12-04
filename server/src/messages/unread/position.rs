use sqlx::PgConnection;
use uuid::Uuid;

use crate::auth::Auth;

const CHANNEL_READ_POSITION_SQL: &str = "
SELECT read_seq FROM channel_read_positions
WHERE organization_id = $1 AND channel_id = $2 AND member_id = $3 AND membership_revision = $4
";

pub(in crate::messages) async fn channel_read_position(
    tx: &mut PgConnection,
    auth: &Auth,
    channel: Uuid,
) -> Result<Option<i64>, sqlx::Error> {
    sqlx::query_scalar(CHANNEL_READ_POSITION_SQL)
        .bind(auth.identity.organization.organization_id)
        .bind(channel)
        .bind(auth.identity.member.id)
        .bind(auth.membership_revision)
        .fetch_optional(tx)
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[fukulow_test::test]
    async fn channel_read_position_uses_full_key(pool: sqlx::PgPool) {
        let app = crate::test_app_pool(pool).await;
        let organization = Uuid::new_v4();
        crate::database::organization_read_only(&app, organization, async |tx| {
            // Small fixtures favor a sequential scan even for a full key lookup.
            sqlx::query("SET LOCAL enable_seqscan=off")
                .execute(&mut *tx)
                .await?;
            let plan: Vec<String> =
                sqlx::query_scalar(&format!("EXPLAIN (COSTS OFF) {CHANNEL_READ_POSITION_SQL}"))
                    .bind(organization)
                    .bind(Uuid::new_v4())
                    .bind(Uuid::new_v4())
                    .bind(0_i64)
                    .fetch_all(tx)
                    .await?;
            assert!(
                plan.iter().any(|line| line.contains("Index Cond:")
                    && ["organization_id", "channel_id", "member_id"]
                        .iter()
                        .all(|column| line.contains(column))),
                "{plan:?}"
            );
            Ok::<_, sqlx::Error>(())
        })
        .await
        .unwrap();
    }
}
