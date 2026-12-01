-- Global maintenance can enumerate a bounded page of ids, with no tenant data.
CREATE FUNCTION public.fukulow_receipt_discovery_organizations(after_id uuid) RETURNS uuid[]
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    SET transaction_timeout = '1s'
    AS $$
        WITH following AS MATERIALIZED (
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
        )
    $$;
REVOKE ALL ON FUNCTION public.fukulow_receipt_discovery_organizations(uuid) FROM PUBLIC;
