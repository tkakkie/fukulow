use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use super::{ApiError, OrganizationCapabilities};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "text", rename_all = "lowercase")]
pub enum Role {
    Owner,
    Admin,
    Member,
    Guest,
}

pub(crate) const ALL_ROLES: [Role; 4] = [Role::Owner, Role::Admin, Role::Member, Role::Guest];

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct Organization {
    pub organization_id: Uuid,
    pub name: String,
    pub capabilities: OrganizationCapabilities,
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct Member {
    pub id: Uuid,
    pub name: String,
    pub role: Role,
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct Identity {
    pub organization: Organization,
    pub member: Member,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct Account {
    pub id: Uuid,
    pub email: String,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct AccountIdentity {
    pub account: Account,
    pub organizations: Vec<Organization>,
}

pub(super) async fn account_identity(
    pool: &sqlx::PgPool,
    account_id: Uuid,
) -> Result<AccountIdentity, ApiError> {
    crate::database::account_read_only(pool, account_id, async |tx: &mut sqlx::PgConnection| {
        let email = sqlx::query_scalar("SELECT email FROM accounts WHERE id = $1")
            .bind(account_id)
            .fetch_one(&mut *tx)
            .await?;
        let organizations = sqlx::query_as::<_, (Uuid, String, Role)>(
            "SELECT o.organization_id, o.name, u.role FROM organizations o JOIN users u USING (organization_id) WHERE u.account_id = $1 AND u.deactivated_at IS NULL ORDER BY o.organization_id"
        ).bind(account_id).fetch_all(&mut *tx).await?.into_iter().map(|(organization_id,name,role)|Organization{organization_id,name,capabilities: OrganizationCapabilities::for_member(organization_id,role)}).collect();
        Ok(AccountIdentity {
            account: Account {
                id: account_id,
                email,
            },
            organizations,
        })
    }).await
}
