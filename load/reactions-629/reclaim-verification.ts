import { config } from './config.ts';

const { organizations, seed } = config.reclaim;
const seconds = seed.endOffsetSecondsExclusive - seed.startOffsetSeconds;

// Both purgers compare against now() minus the receipt lifetime. This finite
// timestamp preserves the fixture's offsets without exposure to either purger.
export const reclaimAnchor = '9999-01-01 UTC';
export const reclaimOrganizations = Object.fromEntries(organizations.map(({ id }, index) =>
  [id, '62900000-0000-4000-8000-' + String(index + 1).padStart(12, '0')]));
const orgValues = organizations.map(({ id, receiptsPerSecond: rate }) =>
  `('${reclaimOrganizations[id]}'::uuid,'${id}',${rate})`).join(',');

export const receiptKeys = `SELECT organization_id, rate, n, md5('${seed.value}/' || label || '/' || n)::uuid operation_id
  FROM (VALUES ${orgValues}) org(organization_id,label,rate)
  CROSS JOIN LATERAL generate_series(rate*${seed.startOffsetSeconds},rate*${seed.endOffsetSecondsExclusive}-1) n`;

type Counts = { rows: number; expected: number; matchedKeys: number };
type Distribution = {
  min: string | null; max: string | null; distinctExpirations: number; offGrid: number;
  histogram: { populatedSeconds: number; minPerSecond: number | null; maxPerSecond: number | null; incorrectSeconds: number };
};
type Verification = {
  start: string;
  commitObservedAt: string | null;
  commitBeforeStart: boolean;
  commitLeadMs: number | null;
  counts: Record<string, Counts>;
  total: number;
  unexpectedRows: number;
  distributionMatches: boolean;
  distribution: Record<string, Distribution> | null;
};

export function scheduleExpirations(sql: (query: string) => string) {
  const result = JSON.parse(sql(`\\set QUIET on
    SET TIME ZONE 'UTC';
    BEGIN;
    LOCK TABLE operation_receipts IN SHARE ROW EXCLUSIVE MODE;
    CREATE TEMP TABLE reclaim_rates ON COMMIT DROP AS
      SELECT * FROM (VALUES ${orgValues}) org(organization_id,label,rate);
    WITH expected AS (${receiptKeys}), unexpected AS (
      SELECT count(*) AS rows FROM operation_receipts r
      WHERE NOT EXISTS (SELECT FROM reclaim_rates o WHERE o.organization_id=r.organization_id)
    ), counts AS (
      SELECT o.organization_id, o.label, o.rate * ${seconds} AS expected,
        count(r.operation_id) AS rows, count(DISTINCT e.operation_id) AS matched
      FROM reclaim_rates o LEFT JOIN operation_receipts r USING (organization_id)
      LEFT JOIN expected e USING (organization_id, operation_id)
      GROUP BY o.organization_id,o.label,o.rate
    )
    SELECT json_object_agg(label,json_build_object('rows',counts.rows,'expected',expected,'matchedKeys',matched)) AS counts,
      sum(counts.rows) + unexpected.rows AS total, unexpected.rows AS unexpected_rows,
      bool_and(counts.rows=expected AND matched=expected) AND unexpected.rows=0 AS keys_match
    FROM counts CROSS JOIN unexpected GROUP BY unexpected.rows
    \\gset
    SELECT date_trunc('milliseconds', clock_timestamp() + interval '15 seconds') AS start
    \\gset
    \\set distribution 'null'
    \\set distribution_matches false
    \\set committed false
    \\if :keys_match
      UPDATE operation_receipts r SET created_at=:'start'::timestamptz - interval '${seed.expiryDays} days' +
        (created_at - timestamptz '${reclaimAnchor}')
      FROM reclaim_rates o WHERE r.organization_id=o.organization_id;
      WITH offsets AS MATERIALIZED (
        SELECT o.organization_id, r.created_at + interval '${seed.expiryDays} days' AS expiry, o.rate,
          extract(epoch FROM (r.created_at + interval '${seed.expiryDays} days' - :'start'::timestamptz)) AS seconds
        FROM reclaim_rates o JOIN operation_receipts r USING (organization_id)
      ), bounds AS (
        SELECT organization_id, min(expiry) AS first, max(expiry) AS last,
          count(DISTINCT expiry) AS distinct_expirations,
          count(*) FILTER (WHERE seconds < ${seed.startOffsetSeconds} OR seconds >= ${seed.endOffsetSecondsExclusive}
            OR mod(seconds * rate, 1) <> 0) AS off_grid
        FROM offsets GROUP BY organization_id
      ), bins AS (
        SELECT organization_id, floor(seconds) AS second, count(*) AS rows
        FROM offsets GROUP BY organization_id, floor(seconds)
      ), histograms AS (
        SELECT organization_id, count(*) AS populated, min(rows) AS min_rows, max(rows) AS max_rows,
          count(*) FILTER (WHERE rows <> rate OR second < ${seed.startOffsetSeconds}
            OR second >= ${seed.endOffsetSecondsExclusive}) AS incorrect
        FROM bins JOIN reclaim_rates USING (organization_id)
        GROUP BY organization_id
      ), per_org AS (
        SELECT label, json_build_object('min',first,'max',last,'distinctExpirations',coalesce(distinct_expirations,0),
          'offGrid',coalesce(off_grid,0),'histogram',json_build_object('populatedSeconds',coalesce(populated,0),
          'minPerSecond',min_rows,'maxPerSecond',max_rows,'incorrectSeconds',coalesce(incorrect,0))) AS evidence,
          CASE WHEN rate=0 THEN first IS NULL ELSE coalesce(
            first = :'start'::timestamptz + ${seed.startOffsetSeconds} * interval '1 second'
            AND last = :'start'::timestamptz + (${seed.endOffsetSecondsExclusive} - 1.0/rate) * interval '1 second'
            AND distinct_expirations = rate * ${seconds} AND off_grid = 0
            AND populated = ${seconds} AND incorrect = 0, false) END AS valid
        FROM reclaim_rates LEFT JOIN bounds USING (organization_id) LEFT JOIN histograms USING (organization_id)
      )
      SELECT json_object_agg(label,evidence) AS distribution, bool_and(valid) AS distribution_matches
      FROM per_org
      \\gset
      SELECT clock_timestamp() < :'start'::timestamptz AS before_start
      \\gset
      \\if :distribution_matches
        \\if :before_start
          COMMIT;
          \\set committed true
        \\endif
      \\endif
    \\endif
    \\if :committed
    \\else
      ROLLBACK;
    \\endif
    WITH finished AS (SELECT CASE WHEN :'committed'::boolean THEN clock_timestamp() END AS at)
    SELECT json_build_object('start',:'start'::timestamptz,'commitObservedAt',at,
      'commitBeforeStart',coalesce(at < :'start'::timestamptz,false),
      'commitLeadMs',extract(epoch FROM (:'start'::timestamptz - at))*1000,'counts',:'counts'::json,
      'total',:'total'::bigint,'unexpectedRows',:'unexpected_rows'::bigint,
      'distributionMatches',:'distribution_matches'::boolean,'distribution',:'distribution'::json)
    FROM finished;`)) as Verification;
  const countsMatch = result.unexpectedRows === 0 && organizations.every(({ id }) => {
    const { rows, expected, matchedKeys } = result.counts[id];
    return rows === expected && matchedKeys === expected;
  });
  const reason = !countsMatch ? 'receipt counts or keys differ from the fixture'
    : !result.distributionMatches ? 'expiry distribution differs from the fixture'
    : !result.commitBeforeStart ? 'schedule did not commit before start' : undefined;
  return { ...result, ...(reason ? { status: 'INVALID' as const, reason } : { status: 'PASS' as const }) };
}
