import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { prefillSQL } from '../slice5/fixture.ts';
import { command, docker, sleep } from '../slice5/stack.ts';
import { config, type Arm } from './config.ts';
import { verifyMixedPages } from './mixed-overlay.ts';
import { overlaySQL } from './overlay-fixture.ts';
import { sampleReclaim } from './reclaim-fixture.ts';
import { replayCreateLogSQL } from './replay-fixture.ts';
import { statementSources } from './statement-sources.ts';

const org = '62900000-0000-4000-8000-000000000001';
const size = config.replay.cells.b.overlayPositions;
const reactors = config.replay.fixture.emoji.count;
const channels = config.replay.fixture.replayChannels.map(({ name }) => ({ name, id: randomUUID(), tail: size * 2 }));
const ids = channels.map(channel => channel.id);

test('fixtures use the replay arm schema for prefill, overlay writes and checksums', () => {
  const a = overlaySQL('A', 'b', reactors, org, channels[0]);
  const b = overlaySQL('B', 'b', reactors, org, channels[0]);
  assert.doesNotMatch(replayCreateLogSQL('A', org, ids), /INSERT INTO channel_log/);
  assert.match(replayCreateLogSQL('B', org, ids), /INSERT INTO channel_log/);
  assert.match(a, /INSERT INTO channel_log \([^)]*operation_id,emoji,present\)/);
  assert.doesNotMatch(a, /INSERT INTO channel_log \([^)]*client_message_id/);
  assert.match(b, /INSERT INTO channel_log \([^)]*sender,client_message_id\)/);
  assert.doesNotMatch(b, /message_reactions|reactions_version/);
  const bChecksum = b.slice(b.indexOf('SELECT md5(concat_ws'));
  assert.match(bChecksum, /FROM channel_message_sequences s\s+JOIN messages m/);
  assert.doesNotMatch(bChecksum, /channel_log/);
});

test('both migrated schemas replay gap-free cell b overlays', {
  skip: process.env.REPLAY_629_TEST_POSTGRES !== '1' && 'set REPLAY_629_TEST_POSTGRES=1 to use disposable Docker PostgreSQL',
}, async () => {
  const postgres = 'replay-fixture-test-' + randomUUID();
  docker('run', '--detach', '--rm', '--pull=never', '--network', 'none', '--name', postgres,
    '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', 'postgres:18.7');
  try {
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        // The entrypoint's temporary instance has a Unix socket too. Wait for PID 1 to be the final server.
        if (docker('exec', postgres, 'cat', '/proc/1/comm') === 'postgres') break;
      } catch { /* Container is still starting. */ }
      await sleep(1000);
    }
    for (const [arm, commit] of [['B', config.replay.arms.B], ['A', 'HEAD']] as const satisfies readonly [Arm, string][]) {
      const sql = (query: string, quiet = true) => command('docker', ['exec', '-i', postgres, 'psql',
        quiet ? '-XqAt' : '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'arm_' + arm.toLowerCase()], query);
      docker('exec', postgres, 'createdb', '-U', 'postgres', 'arm_' + arm.toLowerCase());
      const migrations = command('git', ['ls-tree', '--name-only', commit + ':server/migrations']).split('\n');
      sql(migrations.map(file => `BEGIN;\n${command('git', ['show', `${commit}:server/migrations/${file}`])}\nCOMMIT;`).join('\n'));
      assert.deepEqual(sampleReclaim(query => sql(query, false), 1_800_000_000_000_000).total,
        { rows: 0, oldestExpiredAgeMs: 0 });
      sql(`INSERT INTO organizations (organization_id,name) VALUES ('${org}','Overlay fixture test');
        INSERT INTO accounts (id,email,password_hash)
        SELECT md5(n::text)::uuid,'member-' || n || '@example.invalid','fixture-only' FROM generate_series(0,${reactors - 1}) n;
        INSERT INTO users (organization_id,id,account_id,name,role)
        SELECT '${org}', id, id, email, 'member' FROM accounts;
        INSERT INTO channels (organization_id,id,name,visibility) VALUES
          ${channels.map(({ id, name }) => `('${org}','${id}','${name}','public')`).join(',')};`);
      sql(prefillSQL(org, ids, channels.map(() => size), { members: reactors, perChannel: size }));
      assert.throws(() => sql(replayCreateLogSQL(arm === 'A' ? 'B' : 'A', org, ids)), /shape does not match replay arm/);
      sql(replayCreateLogSQL(arm, org, ids));
      for (const channel of channels) {
        const fingerprints = sql(overlaySQL(arm, 'b', reactors, org, channel)).split('\n');
        assert.match(fingerprints[0], /^[a-f0-9]{32}$/);
        assert.equal(fingerprints.length, arm === 'B' ? 1 : 2);
      }
      const source = statementSources(arm).get(config.replay.observer.statements['shared-refill'].target[0].sql);
      assert.ok(source);
      const evidence = await verifyMixedPages(arm, channels, async ({ channel, afterSeq, limit }) => {
        const parameters = [`'${org}'::uuid`, `'${channel.id}'::uuid`, afterSeq, channel.tail, limit];
        const page = source.replace(/\$([1-5])\b/g, (_, n: string) => String(parameters[Number(n) - 1]));
        const shape = arm === 'A' ? `CASE WHEN kind='reaction'
          THEN duplicate IS NOT TRUE AND operation_id IS NOT NULL AND actor_member_id IS NOT NULL AND emoji IS NOT NULL
            AND present AND message_id IS NOT NULL AND current_reactions_version=1 AND jsonb_array_length(reactions)=${reactors}
          ELSE duplicate IS NOT TRUE AND id IS NOT NULL AND client_message_id IS NOT NULL AND operation_id IS NULL END`
          : `id IS NOT NULL AND client_message_id IS NOT NULL AND operation_id IS NULL`;
        const rows = JSON.parse(sql(`SELECT json_agg(json_build_object('seq',event_seq,'kind',kind,'valid',${shape}) ORDER BY event_seq)
          FROM (${page}) replay_page;`)) as { seq: number; kind: 'create' | 'reaction'; valid: boolean }[];
        assert.ok(rows?.every(row => row.valid), `${arm} ${channel.name} after ${afterSeq} limit ${limit}: invalid event shape`);
        return rows;
      });
      assert.ok(evidence.pages.length > 0);
      assert.ok(evidence.pages.every(page => page.reactions === (arm === 'A' ? page.count / 2 : 0)));
    }
  } finally {
    docker('stop', '-t', '1', postgres);
  }
});
