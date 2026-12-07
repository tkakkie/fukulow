import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { prefillSQL } from '../slice5/fixture.ts';
import { command, docker, sleep } from '../slice5/stack.ts';
import { config, type Arm, type Cell } from './config.ts';
import { verifyMixedPages, type MixedChannel } from './mixed-overlay.ts';
import { overlaySQL } from './overlay-fixture.ts';
import { sampleReclaim } from './reclaim-fixture.ts';
import { replayCreateLogSQL } from './replay-fixture.ts';
import { statementSources } from './statement-sources.ts';

const org = '62900000-0000-4000-8000-000000000001';
const { cells, fixture } = config.replay;
const base = cells.b.overlayPositions;
const fixtureChannel = (name: string, size: number) => ({ name, id: randomUUID(), tail: base + size });
const mixedChannels = fixture.replayChannels.map(({ name }) => fixtureChannel(name, cells.b.overlayPositions));
const overlays = [
  ...mixedChannels.map(channel => ({ cell: 'b' as const, channel, reactors: cells.b.reactors })),
  ...([['c', cells.c.reactors], ['d', cells.d.reactors[0]], ['e', cells.e.reactors], ['f', 0]] as const)
    .map(([cell, reactors]) => ({ cell, reactors, channel: fixtureChannel(cell, cells[cell].overlayPositions) })),
];
const ids = overlays.map(({ channel }) => channel.id);

test('fixtures use the replay arm schema for prefill, overlay writes and checksums', () => {
  const a = overlaySQL('A', 'b', cells.b.reactors, org, mixedChannels[0]);
  const b = overlaySQL('B', 'b', cells.b.reactors, org, mixedChannels[0]);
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

test('both migrated schemas replay gap-free overlays with hydratable current state', {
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
      const members = Math.max(...overlays.map(({ reactors }) => reactors));
      sql(`INSERT INTO organizations (organization_id,name) VALUES ('${org}','Overlay fixture test');
        INSERT INTO accounts (id,email,password_hash)
        SELECT md5(n::text)::uuid,'member-' || n || '@example.invalid','fixture-only' FROM generate_series(0,${members - 1}) n;
        INSERT INTO users (organization_id,id,account_id,name,role)
        SELECT '${org}', id, id, email, 'member' FROM accounts;
        INSERT INTO channels (organization_id,id,name,visibility) VALUES
          ${overlays.map(({ channel: { id, name } }) => `('${org}','${id}','${name}','public')`).join(',')};`);
      sql(prefillSQL(org, ids, ids.map(() => base), { members, perChannel: base }));
      assert.throws(() => sql(replayCreateLogSQL(arm === 'A' ? 'B' : 'A', org, ids)), /shape does not match replay arm/);
      sql(replayCreateLogSQL(arm, org, ids));
      const source = statementSources(arm).get(config.replay.observer.statements['shared-refill'].target[0].sql);
      assert.ok(source);
      const readPage = (channel: MixedChannel, afterSeq: number, limit: number,
        cell: Exclude<Cell, 'a'>, reactors: number) => {
        const deleted = cell === 'f';
        const parameters = [`'${org}'::uuid`, `'${channel.id}'::uuid`, afterSeq, channel.tail, limit];
        const page = source.replace(/\$([1-5])\b/g, (_, n: string) => String(parameters[Number(n) - 1]));
        const create = `seq=event_seq AND id IS NOT NULL AND client_message_id IS NOT NULL AND operation_id IS NULL`;
        const shape = arm === 'A' ? `CASE WHEN kind='reaction'
          THEN duplicate IS NOT TRUE AND operation_id IS NOT NULL AND actor_member_id IS NOT NULL AND emoji IS NOT NULL
            AND source_topic_id IS NULL AND destination_topic_id IS NULL AND present AND message_id IS NOT NULL
            AND current_reactions_version >= event_seq
            AND current_reactions_version = ${cell === 'e' ? channel.tail : 'event_seq'}
            AND current_reactions_version = (SELECT max(l.event_seq) FROM channel_log l
              WHERE l.organization_id='${org}' AND l.channel_id='${channel.id}'
                AND l.kind='reaction' AND l.message_id=replay_page.message_id)
            AND reaction_deleted IS ${deleted} AND ${deleted ? `reactions IS NULL AND EXISTS (
              SELECT FROM messages m WHERE m.organization_id='${org}' AND m.channel_id='${channel.id}'
                AND m.id=replay_page.message_id AND m.body='')` : `
              jsonb_array_length(reactions)=${fixture.emoji.count} AND NOT EXISTS (
                SELECT FROM jsonb_array_elements(reactions) r WHERE (r->>'count')::int <> ${reactors / fixture.emoji.count})`}
          ELSE duplicate IS NOT TRUE AND ${create} END` : create;
        const rows = JSON.parse(sql(`SELECT json_agg(json_build_object('seq',event_seq,'kind',kind,'valid',${shape}) ORDER BY event_seq)
          FROM (${page}) replay_page;`)) as { seq: number; kind: 'create' | 'reaction'; valid: boolean }[];
        assert.ok(rows?.every(row => row.valid), `${arm} ${channel.name} after ${afterSeq} limit ${limit}: invalid event shape`);
        return rows;
      };
      for (const { cell, channel, reactors } of overlays) {
        const deleted = arm === 'A' && cell === 'f';
        const fingerprints = sql(overlaySQL(arm, cell, reactors, org, channel)).split('\n');
        assert.match(fingerprints[0], /^[a-f0-9]{32}$/);
        assert.equal(fingerprints.length, arm === 'A' && !deleted ? 2 : 1);
        if (cell === 'b') continue;
        const limit = config.replay.surfaces['shared-refill'].limit;
        for (let after = base; after < channel.tail; after += limit) {
          const rows = readPage(channel, after, limit, cell, reactors);
          const kind = arm === 'A' ? 'reaction' : 'create';
          assert.equal(rows.length, Math.min(limit, channel.tail - after));
          assert.ok(rows.every((row, i) => row.seq === after + i + 1 && row.kind === kind),
            `${arm} ${cell} after ${after}: wrong replay positions`);
        }
      }
      const evidence = await verifyMixedPages(arm, mixedChannels, async ({ channel, afterSeq, limit }) =>
        readPage(channel, afterSeq, limit, 'b', cells.b.reactors));
      assert.ok(evidence.pages.length > 0);
      assert.ok(evidence.pages.every(page => page.reactions === (arm === 'A' ? page.count / 2 : 0)));
    }
  } finally {
    docker('stop', '-t', '1', postgres);
  }
});
