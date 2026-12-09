use super::*;
use crate::test_support::http::assert_internal_error;

#[fukulow_test::test]
async fn channel_order_position_overflow_returns_internal_error(pool: PgPool) {
    let f = Fixture::new(pool).await;
    let pinned = f.channel("Pinned", "public").await;
    let automatic = f.channel("Automatic", "public").await;
    // A valid explicit bigint slot leaves no representable position for the automatic tail.
    sqlx::query(
        "INSERT INTO member_section_placements (organization_id, member_id, channel_id, position)
         VALUES ($1, $2, $3, $4)",
    )
    .bind(f.owner.org)
    .bind(f.owner.member)
    .bind(pinned)
    .bind(i64::MAX)
    .execute(&f.pools.admin)
    .await
    .unwrap();
    let order = channel_order(None, &[automatic, pinned]);
    let before = f.get(SECTIONS).await;
    assert_eq!(before["other_channel_ids"], json!([pinned, automatic]));
    assert_internal_error(f.send("PUT", CHANNEL_ORDER, order.clone()).await).await;

    let mut tx = f.pools.admin.begin().await.unwrap();
    sqlx::query(
        "LOCK TABLE member_section_placements, member_section_generations
         IN ACCESS EXCLUSIVE MODE NOWAIT",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    let placements: Vec<(Uuid, i64)> = sqlx::query_as(
        "SELECT channel_id, position FROM member_section_placements
         WHERE organization_id=$1 AND member_id=$2",
    )
    .bind(f.owner.org)
    .bind(f.owner.member)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    assert_eq!(placements, [(pinned, i64::MAX)]);
    let generation: Option<i64> = sqlx::query_scalar(
        "SELECT generation FROM member_section_generations WHERE organization_id=$1 AND member_id=$2",
    )
    .bind(f.owner.org)
    .bind(f.owner.member)
    .fetch_optional(&mut *tx)
    .await
    .unwrap();
    assert_eq!(generation, None);
    tx.rollback().await.unwrap();
    assert_eq!(f.get(SECTIONS).await, before);

    sqlx::query(
        "UPDATE member_section_placements SET position=0
         WHERE organization_id=$1 AND member_id=$2 AND channel_id=$3",
    )
    .bind(f.owner.org)
    .bind(f.owner.member)
    .bind(pinned)
    .execute(&f.pools.admin)
    .await
    .unwrap();
    f.changed("PUT", CHANNEL_ORDER, order).await;
    let after = f.get(SECTIONS).await;
    assert_eq!(after["other_channel_ids"], json!([automatic, pinned]));
    assert_eq!(after["generation"], "1");
}
