import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { cReadSql } from './c-read-sql.ts';
import { countSql } from './sql.ts';

const source = (file: string) => readFileSync(new URL(`../../server/src/${file}`, import.meta.url), 'utf8');

test('hybrid C prepares both projection directions with production visibility', () => {
  const { counts, projection, newer } = cReadSql(source);
  assert.equal(counts, countSql(source));
  const access = "SELECT visible FROM (SELECT u.id, u.membership_revision, EXISTS (SELECT 1 FROM channels c "
    + "WHERE c.organization_id = $1 AND c.id = $4 AND ((c.kind='channel' AND c.visibility = 'public' "
    + "AND u.role IN ('owner','admin','member')) OR (u.role IN ('owner','admin','member','guest') "
    + "AND EXISTS (SELECT 1 FROM channel_members cm WHERE cm.organization_id = c.organization_id "
    + "AND cm.channel_id = c.id AND cm.member_id = u.id AND cm.membership_revision = u.membership_revision "
    + "AND (c.kind='channel' OR u.id IN(c.lower_member_id,c.higher_member_id)))))) AS visible "
    + "FROM (SELECT id, membership_revision, role FROM users WHERE organization_id = $1 AND deactivated_at IS NULL "
    + "AND id = $2 AND membership_revision = $3) u) visibility";
  for (const sql of [projection, newer]) assert.ok(sql.includes(`(SELECT (${access}) AS visible)`));
  assert.ok(projection.includes('t.last_seq <= LEAST($5::bigint, $6::bigint - 1)'));
  assert.ok(newer.includes('t.last_seq > $6::bigint AND t.last_seq <= $5::bigint'));
});

test('hybrid C refuses a change to the policy used to expand the projection role lists', () => {
  assert.throws(() => cReadSql(file => file === 'auth/authorization.rs'
    ? source(file).replace('Action::ReadChannel => visible,', 'Action::ReadChannel => false,')
    : source(file)), /hybrid C projection visibility source drift/);
});
