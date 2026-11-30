import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { fixtureSeed, smoke } from './cells.ts';
import { fixture } from './fixture.ts';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const seededId = (kind: string) => sha256(`${fixtureSeed}/${kind}`).slice(0, 20) + '000000000000';
const startUs = Date.UTC(2026, 0, 10) * 1000;
const cell = { ...smoke, organizations: 2, active: 1, seconds: 2, initialRows: 0 };

test('idle Organizations get the seeded Member and Channel and affect the checksum', () => {
  const f = fixture(cell, startUs);
  const [idle, active] = f.organizations;
  const account = seededId('account');
  const actor = seededId('actor');
  const channel = seededId('channel');
  const bothOrganizations = `FROM organizations WHERE organization_id BETWEEN '${idle}'::uuid AND '${active}'::uuid`;
  assert.ok(f.seedSql.split('INSERT INTO users')[1].split('INSERT INTO channels')[0].includes(bothOrganizations));
  assert.ok(f.seedSql.split('INSERT INTO channels')[1].split('INSERT INTO operation_receipts')[0].includes(bothOrganizations));

  const facts = [
    `a|${account}|receipt-reclaim@example.invalid|disabled-fixture`,
    ...f.organizations.flatMap((organization, i) => [
      `o|${organization}|Receipt reclaim ${i}`,
      `u|${organization}|${actor}|${account}|Receipt Fixture|owner`,
      `c|${organization}|${channel}|receipt-fixture|public`,
    ]),
  ];
  const op = seededId('expiring');
  const target = seededId('target');
  const intent = sha256(`${fixtureSeed}/intent`);
  const firstCreatedAtUs = Date.UTC(2026, 0, 3) * 1000;
  const rows = Array.from({ length: 155 }, (_, i) => {
    const operation = op.slice(0, 20) + i.toString(16).padStart(12, '0');
    return `r|${active}|${actor}|${operation}|move|${channel}|${target}|${intent}|1|false|${firstCreatedAtUs + i * 400_000}|1`;
  });
  facts.push(`d|${active}|${op.slice(0, 29)}|${sha256(rows.join('\n'))}`);
  assert.equal(f.expectedChecksum, sha256(facts.sort().join('\n')));
  assert.notEqual(f.expectedChecksum, sha256(facts.filter(fact => !fact.startsWith(`u|${idle}|`) &&
    !fact.startsWith(`c|${idle}|`)).join('\n')));
});

test('the owner seed inserts the full duration and 60-second expiry tail before commit', () => {
  const f = fixture(cell, startUs);
  const [idle, active] = f.organizations;
  const receiptSql = f.seedSql.split('INSERT INTO operation_receipts')[1];
  assert.equal(f.expiringRows, 155);
  assert.ok(receiptSql.includes(`FROM unnest(ARRAY['${active}'::uuid])`));
  assert.ok(!receiptSql.includes(idle));
  assert.match(receiptSql, /2026-01-10T00:00:00\.000000Z' - interval '168 hours'/);
  assert.match(receiptSql, /floor\(i \* 1000000\.0 \/ 2\.5\)/);
  assert.match(receiptSql, /generate_series\(0, 154\) AS g\(i\);\s*COMMIT;/);
  assert.notEqual(f.expectedChecksum, fixture(cell, startUs + 1_000_000).expectedChecksum);
  assert.notEqual(f.expectedChecksum, fixture({ ...cell, seconds: 3 }, startUs).expectedChecksum);
});
