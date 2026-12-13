use super::*;

pub(super) async fn ids(tx: &mut PgConnection, owner: Owner) -> Result<HashSet<Uuid>, sqlx::Error> {
    let ids = sqlx::query_scalar(
        "SELECT channel_id FROM channel_mutes WHERE organization_id=$1 AND member_id=$2",
    )
    .bind(owner.org)
    .bind(owner.member)
    .fetch_all(tx)
    .await?;
    Ok(ids.into_iter().collect())
}

pub(super) async fn set(
    tx: &mut PgConnection,
    owner: Owner,
    channel: Uuid,
    muted: bool,
) -> Result<bool, sqlx::Error> {
    let query = if muted {
        "INSERT INTO channel_mutes (organization_id, member_id, channel_id) VALUES ($1,$2,$3)
         ON CONFLICT (organization_id, member_id, channel_id) DO NOTHING"
    } else {
        "DELETE FROM channel_mutes WHERE organization_id=$1 AND member_id=$2 AND channel_id=$3"
    };
    let result = sqlx::query(query)
        .bind(owner.org)
        .bind(owner.member)
        .bind(channel)
        .execute(tx)
        .await?;
    Ok(result.rows_affected() != 0)
}
