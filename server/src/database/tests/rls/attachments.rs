use super::{database, pools, sqlstate, tenant_base};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

#[fukulow_test::test]
async fn attachment_foreign_channel_and_uploader_are_rejected_within_org_context(pool: PgPool) {
    let pools = pools(pool).await;
    let a = tenant_base(&pools.admin).await;
    let b = tenant_base(&pools.admin).await;
    for (channel, member, constraint) in [
        (
            b.channel,
            a.member,
            "attachments_organization_id_channel_id_fkey",
        ),
        (
            a.channel,
            b.member,
            "attachments_organization_id_uploader_fkey",
        ),
    ] {
        let error =
            database::organization(&pools.app, a.organization, async |tx: &mut PgConnection| {
                sqlx::query(
                    "INSERT INTO public.attachments
                (organization_id, id, channel_id, uploader, client_upload_id, content_length)
                VALUES ($1, $2, $3, $4, $5, 1)",
                )
                .bind(a.organization)
                .bind(Uuid::new_v4())
                .bind(channel)
                .bind(member)
                .bind(Uuid::new_v4())
                .execute(tx)
                .await
            })
            .await
            .unwrap_err();
        assert_eq!(sqlstate(&error).as_deref(), Some("23503"));
        assert_eq!(
            error.as_database_error().unwrap().constraint(),
            Some(constraint)
        );
    }
}
