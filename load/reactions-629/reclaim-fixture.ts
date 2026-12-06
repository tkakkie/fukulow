import { config, type Arm } from './config.ts';
import { reclaimAnchor, reclaimOrganizations, receiptKeys } from './reclaim-verification.ts';
import type { Sweep } from './reclaim.ts';

const { organizations, seed } = config.reclaim;
const uuid = (n: number) => '62900000-0000-4000-8000-' + String(n).padStart(12, '0');

export { reclaimOrganizations, scheduleExpirations } from './reclaim-verification.ts';

export function seedReclaim(sql: (query: string) => string, arm: Arm) {
  sql(`BEGIN;
    CREATE TEMP TABLE reclaim_orgs (id uuid, label text, rate int, actor uuid, channel uuid) ON COMMIT DROP;
    INSERT INTO reclaim_orgs VALUES ${organizations.map(({ id, receiptsPerSecond }, index) =>
      `('${reclaimOrganizations[id]}','${id}',${receiptsPerSecond},'${uuid(index + 101)}','${uuid(index + 201)}')`).join(',')};
    INSERT INTO organizations (organization_id,name) SELECT id,label FROM reclaim_orgs;
    INSERT INTO accounts (id,email,password_hash) SELECT actor,label || '@example.invalid','probe-only' FROM reclaim_orgs WHERE rate>0;
    INSERT INTO users (organization_id,id,account_id,name,role) SELECT id,actor,actor,label,'member' FROM reclaim_orgs WHERE rate>0;
    INSERT INTO channels (organization_id,id,name,visibility) SELECT id,channel,'load-reclaim','public' FROM reclaim_orgs WHERE rate>0;
    COMMIT;`);
  // Retain the same receipt keys on both arms. B predates Reaction receipts.
  sql(`INSERT INTO operation_receipts (organization_id,actor,operation_id,kind,channel_id,target_id,
      intent_digest,outcome_version,outcome_deleted,outcome_event_seq,created_at${arm === 'A' ? ',outcome_present' : ''})
    SELECT o.organization_id,u.id,keys.operation_id,'${arm === 'A' ? 'reaction' : 'move'}',c.id,u.id,
      sha256(convert_to('preregistered','UTF8')),1,false,1,
      timestamptz '${reclaimAnchor}' + (keys.n::double precision/keys.rate) * interval '1 second'${arm === 'A' ? ',true' : ''}
    FROM organizations o JOIN users u USING (organization_id) JOIN channels c USING (organization_id)
    JOIN (${receiptKeys}) keys ON keys.organization_id=o.organization_id;`);
}

export function reclaimSampleSql(atUs: number) {
  if (!Number.isSafeInteger(atUs) || atUs <= 0) throw new Error('Invalid purge visit clock');
  const values = Object.entries(reclaimOrganizations).map(([label, id]) => `('${label}','${id}'::uuid)`).join(',');
  return `\\set QUIET on
    SET pg_stat_statements.track='none';
    WITH cutoff AS (SELECT to_timestamp(${atUs}/1000000.0)-interval '${seed.expiryDays} days' AS ts)
    SELECT json_object_agg(o.label,json_build_object('rows',b.rows,'oldestExpiredAgeMs',b.age))
    FROM (VALUES ${values}) o(label,id) CROSS JOIN cutoff
    CROSS JOIN LATERAL (SELECT count(*) rows, coalesce(extract(epoch FROM ts-min(created_at))*1000,0) age
      FROM operation_receipts WHERE organization_id=o.id AND created_at<=ts) b;`;
}

export function readReclaimSample(raw: string): NonNullable<Sweep['sample']> {
  const sampled = JSON.parse(raw) as NonNullable<Sweep['sample']>['organizations'];
  const total = Object.values(sampled).reduce((sum, row) =>
    ({ rows: sum.rows + row.rows, oldestExpiredAgeMs: Math.max(sum.oldestExpiredAgeMs, row.oldestExpiredAgeMs) }),
  { rows: 0, oldestExpiredAgeMs: 0 });
  return { organizations: sampled, total };
}

export function sampleReclaim(sql: (query: string) => string, atUs: number) {
  return readReclaimSample(sql(reclaimSampleSql(atUs)));
}
