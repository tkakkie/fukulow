use super::{ApiError, Auth, auth};
use serde::{Deserialize, Serialize};
use sqlx::PgConnection;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DmKind {
    Dm,
}
#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct DmPeer {
    pub id: Uuid,
    pub name: String,
    pub active: bool,
}
#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct DmDiscovery {
    pub id: Uuid,
    pub kind: DmKind,
    pub peer: DmPeer,
}

pub(crate) struct SelectedDm {
    pub identity: DmDiscovery,
    pub created_at: String,
}

// Grant projection limits the authorized candidate set before identity/count work.
pub(crate) async fn select(
    connection: &mut PgConnection,
    auth: &Auth,
    boundary: Option<(&str, Uuid)>,
    ids: Option<&[Uuid]>,
) -> Result<Vec<SelectedDm>, ApiError> {
    auth::member_queries::require_current(connection, auth).await?;
    // Separate shapes keep generic prepared plans from filtering the entire
    // grant order for optional predicates. Bound candidates before pair lookups.
    let filter = if ids.is_some() {
        "AND channel_id=ANY($4::uuid[])"
    } else if boundary.is_some() {
        "AND (dm_created_at,channel_id)<($4::timestamptz,$5::uuid)"
    } else {
        ""
    };
    let sql = "SELECT cm.channel_id, CASE WHEN c.lower_member_id=$2 THEN c.higher_member_id ELSE c.lower_member_id END, c.created_at::text FROM (SELECT organization_id,channel_id,dm_created_at FROM channel_members WHERE organization_id=$1 AND member_id=$2 AND membership_revision=$3 AND dm_created_at IS NOT NULL {filter} ORDER BY dm_created_at DESC,channel_id DESC LIMIT 51) cm JOIN channels c ON c.organization_id=cm.organization_id AND c.id=cm.channel_id WHERE c.kind='dm' AND $2 IN(c.lower_member_id,c.higher_member_id) ORDER BY cm.dm_created_at DESC,cm.channel_id DESC".replace("{filter}", filter);
    let query = sqlx::query_as(&sql)
        .bind(auth.identity.organization.organization_id)
        .bind(auth.identity.member.id)
        .bind(auth.membership_revision);
    let query = if let Some(ids) = ids {
        query.bind(ids)
    } else if let Some((created_at, id)) = boundary {
        query.bind(created_at).bind(id)
    } else {
        query
    };
    let mut rows: Vec<(Uuid, Uuid, String)> = query.fetch_all(&mut *connection).await?;
    if let Some(ids) = ids {
        rows.sort_unstable_by_key(|row| ids.iter().position(|id| *id == row.0));
    }
    identities(connection, auth, rows).await
}

pub(crate) async fn identities(
    connection: &mut PgConnection,
    auth: &Auth,
    rows: Vec<(Uuid, Uuid, String)>,
) -> Result<Vec<SelectedDm>, ApiError> {
    let peers = auth::member_queries::participants(
        connection,
        auth.identity.organization.organization_id,
        &rows.iter().map(|r| r.1).collect::<Vec<_>>(),
        false,
    )
    .await?;
    let mut peers: std::collections::HashMap<_, _> = peers
        .into_iter()
        .map(|p| (p.id, (p.name, p.active)))
        .collect();
    rows.into_iter()
        .map(|(id, peer, created_at)| {
            let (name, active) = peers
                .remove(&peer)
                .ok_or(crate::database::InternalError::Invariant)?;
            Ok(SelectedDm {
                identity: DmDiscovery {
                    id,
                    kind: DmKind::Dm,
                    peer: DmPeer {
                        id: peer,
                        name,
                        active,
                    },
                },
                created_at,
            })
        })
        .collect()
}
