import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { command, docker, sleep } from '../slice5/stack.ts';
import { config } from './config.ts';
import { reclaimOrganizations, scheduleExpirations, seedReclaim } from './reclaim-fixture.ts';
import { reclaimAnchor } from './reclaim-verification.ts';
import { matchesStatement, statementSources } from './statement-sources.ts';
import { seedWriteTraffic } from './write-fixture.ts';

test('D6 fixtures survive each pinned purger and reject corrupt schedules on live PostgreSQL', {
  skip: process.env.REPLAY_629_TEST_POSTGRES !== '1' && 'set REPLAY_629_TEST_POSTGRES=1 to use disposable Docker PostgreSQL',
}, async t => {
  const postgres = 'reclaim-fixture-test-' + randomUUID();
  docker('run', '--detach', '--rm', '--pull=never', '--network', 'none', '--name', postgres,
    '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', 'postgres:18.7');
  try {
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        if (docker('exec', postgres, 'cat', '/proc/1/comm') === 'postgres') break;
      } catch { /* Container is still starting. */ }
      await sleep(1000);
    }
    for (const [arm, commit] of [['B', config.replay.arms.B], ['A', '3e8de432']] as const) {
      const db = 'arm_' + arm.toLowerCase();
      const sql = (query: string) => command('docker', ['exec', '-i', postgres, 'psql', '-XAt',
        '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', db], query);
      docker('exec', postgres, 'createdb', '-U', 'postgres', db);
      const migrations = command('git', ['ls-tree', '--name-only', commit + ':server/migrations']).split('\n');
      sql(migrations.map(file => `BEGIN;\n${command('git', ['show', `${commit}:server/migrations/${file}`])}\nCOMMIT;`).join('\n'));
      seedReclaim(sql, arm);
      const org = reclaimOrganizations['active-1'];
      const where = `organization_id='${org}'`;
      const key = (n: number) => `${where} AND operation_id=md5('${config.reclaim.seed.value}/active-1/${n}')::uuid`;
      const purgeSource = [...statementSources(arm).values()].find(query => /DELETE FROM operation_receipts/.test(query));
      assert.ok(purgeSource);
      const rust = command('git', ['show', commit + ':server/src/messages/receipts.rs']);
      const actual = rust.match(/"WITH expired AS MATERIALIZED \([\s\S]*?"/)?.[0]
        .slice(1, -1).replace(/\\\s*\n\s*/g, ' ').replace('{BATCH_ROWS}', '1000');
      assert.ok(actual && matchesStatement(purgeSource, actual));
      const role = 'purger_' + db;
      sql(`CREATE ROLE ${role}; GRANT SELECT, DELETE, UPDATE (created_at) ON operation_receipts TO ${role};`);
      const purge = (organization: string) => sql(`BEGIN;
        SET LOCAL ROLE ${role};
        SET LOCAL fukulow.organization_id='${organization}';
        ${actual.replaceAll('$1', `'${organization}'::uuid`).replaceAll('$2', `'${config.reclaim.seed.expiryDays} days'`)};
        ROLLBACK;`);
      for (const organization of Object.values(reclaimOrganizations))
        assert.match(purge(organization), /DELETE 0/);

      await t.test(`${arm} previous anchor would be purged`, () => {
        sql(`UPDATE operation_receipts SET created_at=created_at-timestamptz '${reclaimAnchor}'+timestamptz '2000-01-01 UTC' WHERE ${where};`);
        assert.match(purge(org), /DELETE 1000/);
        sql(`UPDATE operation_receipts SET created_at=created_at-timestamptz '2000-01-01 UTC'+timestamptz '${reclaimAnchor}' WHERE ${where};`);
      });

      if (arm === 'A') {
        for (const [name, change] of [
          ['deleted receipt', `DELETE FROM operation_receipts WHERE ${key(0)};`],
          ['extra receipt', `INSERT INTO operation_receipts SELECT organization_id,actor,gen_random_uuid(),kind,channel_id,target_id,
            intent_digest,outcome_version,outcome_deleted,created_at,outcome_event_seq,outcome_present
            FROM operation_receipts WHERE ${key(0)};`],
          ['wrong per-second rate', `UPDATE operation_receipts SET created_at=created_at+interval '1 second 1 millisecond' WHERE ${key(1)};`],
          ['shifted minimum', `UPDATE operation_receipts SET created_at=created_at+interval '1 millisecond' WHERE ${key(0)};`],
          ['shifted maximum', `UPDATE operation_receipts SET created_at=created_at+interval '1 millisecond' WHERE ${key(74999)};`],
        ]) {
          await t.test(name, () => {
            sql(`CREATE TABLE reclaim_backup AS SELECT * FROM operation_receipts WHERE ${where}; ${change}`);
            const result = scheduleExpirations(sql);
            assert.equal(result.status, 'INVALID');
            assert.equal(result.commitObservedAt, null);
            assert.equal(sql(`SELECT min(created_at) >= timestamptz '${reclaimAnchor}' FROM operation_receipts;`), 't');
            sql(`DELETE FROM operation_receipts WHERE ${where}; INSERT INTO operation_receipts SELECT * FROM reclaim_backup; DROP TABLE reclaim_backup;`);
          });
        }
      }

      const traffic = seedWriteTraffic({ sql }, arm);
      assert.equal(traffic.reduce((sum, org) => sum + org.actors.length, 0), config.reclaim.sendsPerSecond);
      assert.ok(traffic.every(org => org.targets.length === config.reclaim.durationSeconds + 1));
      if (arm === 'B') {
        await t.test('late commit observation invalidates the schedule', () => {
          const result = scheduleExpirations(query => sql(query.replace(
            'THEN clock_timestamp() END', "THEN clock_timestamp() + interval '1 minute' END")));
          assert.equal(result.status, 'INVALID');
          assert.equal(result.commitBeforeStart, false);
          assert.ok(result.commitObservedAt);
          sql(`UPDATE operation_receipts SET created_at=created_at-timestamptz '${result.start}'
            + interval '${config.reclaim.seed.expiryDays} days' + timestamptz '${reclaimAnchor}';`);
        });
      }

      const result = scheduleExpirations(sql);
      assert.equal(result.status, 'PASS', JSON.stringify(result));
      assert.equal(result.commitBeforeStart, true);
      assert.ok(Date.parse(result.commitObservedAt!) < Date.parse(result.start));
      assert.equal(result.total, 75_000 * 4);
      assert.equal(result.total, 300_000);
      const distributions = result.distribution;
      assert.ok(distributions);
      for (const { id, active } of config.reclaim.organizations) {
        const rows = active ? 75_000 : 0;
        assert.deepEqual(result.counts[id], { rows, expected: rows, matchedKeys: rows });
        const distribution: NonNullable<ReturnType<typeof scheduleExpirations>['distribution']>[string] = distributions[id];
        assert.equal(distribution.distinctExpirations, rows);
        assert.deepEqual(distribution.histogram, active
          ? { populatedSeconds: 600, minPerSecond: 125, maxPerSecond: 125, incorrectSeconds: 0 }
          : { populatedSeconds: 0, minPerSecond: null, maxPerSecond: null, incorrectSeconds: 0 });
        assert.equal(distribution.min && Date.parse(distribution.min), active ? Date.parse(result.start) : null);
        assert.equal(distribution.max && Date.parse(distribution.max), active ? Date.parse(result.start) + 599_992 : null);
      }
    }
  } finally {
    docker('stop', '-t', '1', postgres);
  }
});
