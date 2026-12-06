// The definer bodies are recorded under fukulow, even when replay_purger
// or the API's DM discovery worker is the session login.
export const receiptDiscoveryBody = {
  source: 'fukulow_receipt_discovery_organizations body',
  role: 'owner',
  toplevel: false,
  sql: `WITH following AS MATERIALIZED (
    SELECT organization_id FROM public.organizations
    WHERE organization_id > after_id ORDER BY organization_id LIMIT 32
  ), preceding AS (
    SELECT organization_id FROM public.organizations
    WHERE after_id IS NULL OR organization_id <= after_id
    ORDER BY organization_id LIMIT (32 - (SELECT count(*) FROM following))
  )
  SELECT ARRAY(
    SELECT organization_id FROM (
      SELECT organization_id, false AS wrapped FROM following
      UNION ALL
      SELECT organization_id, true AS wrapped FROM preceding
    ) AS page ORDER BY wrapped, organization_id
  )`,
} as const;

export const maintenanceOrganizationBody = {
  source: 'fukulow_next_maintenance_organization body',
  role: 'owner',
  toplevel: false,
  sql: `SELECT COALESCE(
    (SELECT organization_id FROM public.organizations
     WHERE organization_id > after_id ORDER BY organization_id LIMIT 1),
    (SELECT organization_id FROM public.organizations ORDER BY organization_id LIMIT 1)
  )`,
} as const;

export const dmDiscoveryOrganization = {
  source: 'DM discovery Organization lookup',
  role: 'api',
  toplevel: true,
  sql: 'SELECT public.fukulow_next_maintenance_organization($1)',
} as const;

export const dmDiscoveryRevisions = {
  source: 'DM discovery obsolete revision lookup',
  role: 'api',
  toplevel: true,
  sql: `SELECT c.member_id,c.membership_revision FROM dm_discovery_counters c
    JOIN (SELECT organization_id,id,membership_revision FROM users) u
    ON u.organization_id=c.organization_id AND u.id=c.member_id
    WHERE c.organization_id=$1 AND c.membership_revision<u.membership_revision
    ORDER BY c.member_id,c.membership_revision LIMIT 1 FOR UPDATE OF c SKIP LOCKED`,
} as const;

// This tick is a clock for the WebSocket schedule. It stays outside timed
// brackets because the same worker can also execute the page access SQL.
export const sessionRecheck = {
  source: 'WebSocket Account Session recheck',
  role: 'api',
  toplevel: true,
  sql: `SELECT registered.organization_id, registered.token_hash,
    CASE WHEN s.token_hash IS NULL OR s.expires_at <= clock_timestamp() THEN 4001
      WHEN u.id IS NULL OR u.deactivated_at IS NOT NULL OR u.membership_revision != registered.revision THEN 4003
      ELSE 0 END
    FROM unnest($1::uuid[], $2::bytea[], $3::bigint[]) AS registered(organization_id, token_hash, revision)
    LEFT JOIN account_sessions s ON s.token_hash = registered.token_hash
    LEFT JOIN users u ON u.organization_id = registered.organization_id AND u.account_id = s.account_id`,
} as const;
