import { createHash } from 'node:crypto';
import { fixtureSeed, type Cell } from './cells.ts';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const prefix = (kind: string) => digest(`${fixtureSeed}/${kind}`).slice(0, 20);
const id = (kind: string, i: number) => prefix(kind) + i.toString(16).padStart(12, '0');
const uuid = (hex: string) => `'${hex}'::uuid`;
const unhyphenated = (column: string) => `replace(${column}::text, '-', '')`;
const intent = digest(`${fixtureSeed}/intent`);
export function timestamp(atUs: number) {
  const iso = new Date(Math.floor(atUs / 1000)).toISOString();
  return `TIMESTAMPTZ '${iso.slice(0, -1)}${String(atUs % 1000).padStart(3, '0')}Z'`;
}

export function fixture(cell: Cell, seedAtUs: number) {
  const organizations = Array.from({ length: cell.organizations }, (_, i) => id('organization', i));
  const active = Array.from({ length: cell.active }, (_, i) => organizations[Math.floor((i + 0.5) * cell.organizations / cell.active)]);
  const account = id('account', 0);
  const actor = id('actor', 0);
  const channel = id('channel', 0);
  const target = id('target', 0);
  const taggedAtUs = seedAtUs - (168 * 3600 + 90 * 60) * 1_000_000;
  const activeSql = active.map(uuid).join(', ');
  const initial = cell.id === 'smoke' ? active.at(-1)! : active[0];

  const receipt = (kind: string, from: number, to: number, createdAt: string, scope: string) => `
    INSERT INTO operation_receipts
      (organization_id, actor, operation_id, kind, channel_id, target_id, intent_digest,
       outcome_version, outcome_deleted, created_at, outcome_event_seq)
    SELECT o.organization_id, ${uuid(actor)}, ('${prefix(kind)}' || lpad(to_hex(i), 12, '0'))::uuid,
      'move', ${uuid(channel)}, ${uuid(target)}, decode('${intent}', 'hex'), 1, false, ${createdAt}, 1
    FROM unnest(ARRAY[${scope}]) AS o(organization_id)
    CROSS JOIN generate_series(${from}, ${to - 1}) AS g(i)`;

  const seedSql = `
    BEGIN;
    INSERT INTO organizations (organization_id, name)
      SELECT ('${prefix('organization')}' || lpad(to_hex(i), 12, '0'))::uuid, 'Receipt reclaim ' || i
      FROM generate_series(0, ${cell.organizations - 1}) AS g(i);
    INSERT INTO accounts (id, email, password_hash)
      VALUES (${uuid(account)}, 'receipt-reclaim@example.invalid', 'disabled-fixture');
    INSERT INTO users (organization_id, id, account_id, name, role)
      SELECT organization_id, ${uuid(actor)}, ${uuid(account)}, 'Receipt Fixture', 'owner'
      FROM organizations WHERE organization_id IN (${activeSql});
    INSERT INTO channels (organization_id, id, name, visibility)
      SELECT organization_id, ${uuid(channel)}, 'receipt-fixture', 'public'
      FROM organizations WHERE organization_id IN (${activeSql});
    ${cell.initialRows ? receipt('initial', 0, cell.initialRows, timestamp(taggedAtUs), uuid(initial)) + ';' : ''}
    COMMIT;`;
  // Hash sorted facts read back from PostgreSQL against the deterministic fixture.
  const expected = [
    ...organizations.map((organization, i) => `o|${organization}|Receipt reclaim ${i}`),
    `a|${account}|receipt-reclaim@example.invalid|disabled-fixture`,
    ...active.flatMap(organization => [
      `u|${organization}|${actor}|${account}|Receipt Fixture|owner`,
      `c|${organization}|${channel}|receipt-fixture|public`,
    ]),
    ...Array.from({ length: cell.initialRows }, (_, i) =>
      `r|${initial}|${actor}|${id('initial', i)}|move|${channel}|${target}|${intent}|1|false|${taggedAtUs}|1`),
  ].sort().join('\n');
  const checksumSql = `
    SELECT encode(sha256(convert_to(string_agg(line, E'\\n' ORDER BY line COLLATE "C"), 'UTF8')), 'hex')
    FROM (
      SELECT concat_ws('|', 'o', ${unhyphenated('organization_id')}, name) FROM organizations
      UNION ALL SELECT concat_ws('|', 'a', ${unhyphenated('id')}, email, password_hash) FROM accounts
      UNION ALL SELECT concat_ws('|', 'u', ${unhyphenated('organization_id')}, ${unhyphenated('id')}, ${unhyphenated('account_id')}, name, role) FROM users
      UNION ALL SELECT concat_ws('|', 'c', ${unhyphenated('organization_id')}, ${unhyphenated('id')}, name, visibility) FROM channels
      UNION ALL SELECT concat_ws('|', 'r', ${unhyphenated('organization_id')}, ${unhyphenated('actor')}, ${unhyphenated('operation_id')},
        kind, ${unhyphenated('channel_id')}, ${unhyphenated('target_id')}, encode(intent_digest, 'hex'),
        outcome_version, outcome_deleted::text, (extract(epoch FROM created_at) * 1000000)::bigint, outcome_event_seq)
      FROM operation_receipts
    ) AS facts(line);`;

  return {
    organizations, active, activeSql, seedSql, checksumSql, expectedChecksum: digest(expected), taggedAtUs,
    pollSql: `SELECT count(*) FROM operation_receipts WHERE organization_id = ${uuid(initial)}
      AND created_at >= ${timestamp(taggedAtUs)} AND created_at < ${timestamp(taggedAtUs + 1_000_000)};`,
    arrivalsSql(kind: 'expiring' | 'live', from: number, to: number, startUs: number) {
      const expiry = `${timestamp(startUs)} + (floor(i * 1000000.0 / ${cell.rate}) || ' microseconds')::interval`;
      const createdAt = kind === 'expiring' ? `${expiry} - interval '168 hours'` : 'clock_timestamp()';
      return receipt(kind, from, to, createdAt, activeSql) + ';';
    },
  };
}
export type Fixture = ReturnType<typeof fixture>;
