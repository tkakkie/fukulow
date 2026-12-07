import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { drivingCandidates } from '../d3r/path.ts';
import { channel, member, org, uuid } from '../seed.ts';
import { execute, prepare } from './arguments.ts';
import { censusSql } from './census-sql.ts';
import type { Fixture } from './fixture.ts';
import { cells } from './plan.ts';
import { probeProfileSql, probeProfileVariants } from './probes.ts';
import { transaction } from './psql.ts';
import { buildPages, selectionSql, variants, type Variant } from './variants.ts';

const migrations = new URL('../../../server/migrations/', import.meta.url);
const organization = org(1);
const channelId = channel(1, 1);
const account = uuid(100);
const sender = member(1, 1);
const message = uuid(200);

test('diagnostic SQL prepares on the migrated Search schema', async t => {
  const container = process.env.SEARCH_ORACLE_POSTGRES;
  assert.ok(container, 'Set SEARCH_ORACLE_POSTGRES to the PostgreSQL test container');
  const database = 'd3r_sql_' + randomUUID().replaceAll('-', '');
  const psql = (input: string, label: string, db = database) => {
    const result = spawnSync('docker', ['exec', '-i', container, 'psql', '-XqAt', '-U', 'postgres',
      '-d', db, '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose'], {input, encoding: 'utf8', timeout: 30_000});
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `${label}\n${result.stderr}`);
    return result.stdout.trim();
  };
  psql(`CREATE DATABASE ${database};`, 'create SQL test database', 'postgres');
  t.after(() => psql(`DROP DATABASE ${database};`, 'drop SQL test database', 'postgres'));

  const schema = readdirSync(migrations).filter(file => file.endsWith('.sql')).sort().map(file =>
    `BEGIN;\n${readFileSync(new URL(file, migrations), 'utf8')}\nCOMMIT;`);
  psql(schema.join('\n'), 'apply server migrations');

  const pages = buildPages();
  async function checkPrepares(label: string, sql: string, variant: Variant, extra = '') {
    await t.test(label, () => {
      psql(`${prepare(sql, variant).trimEnd().replace(/;$/, '')};\n${extra}\nDEALLOCATE diag_page;`, label);
    });
  }
  for (const variant of variants) {
    await checkPrepares(`${variant} page`, pages[variant], variant);
    await checkPrepares(`${variant} standalone selection`, selectionSql(pages, variant), variant);
  }
  for (const variant of probeProfileVariants) {
    await checkPrepares(`${variant} probe profile`, probeProfileSql(pages, variant), variant);
  }

  const channels = [channelId, ...Array.from({length: 223}, (_, index) => channel(1, index + 2))];
  const fixture: Fixture = {
    container, database, organization, owner: 'postgres', image: '',
    channels: {1: [channelId], 20: channels.slice(0, 20), 224: channels, base0: [], priv2: [], mixed30: []},
    previous: {T1: {driving: 0, probes: 0, visits: 0}, L1: {driving: 0, probes: 0, visits: 0}}, a4: [],
  };
  // #1395 uses the same seven bind slots even for a 256-scalar token. Plan the
  // EXPLAIN EXECUTE wrapper with actual long-query bindings without executing it.
  const longTokens = [Array.from({length: 256}, (_, index) => String.fromCodePoint(0x4e00 + index)).join('')];
  const ranked = drivingCandidates(longTokens);
  assert.equal(ranked.length, 8);
  for (const {variant, scope} of cells().filter(cell => cell.t1395 && cell.query === 'M-L254')) {
    const statement = execute(fixture, scope, longTokens, ranked, variant);
    await checkPrepares(`#1395 M-L254 ${variant} EXPLAIN EXECUTE`, pages[variant], variant,
      `EXPLAIN (BUFFERS, FORMAT JSON) ${statement};`);
  }

  await t.test('unbound census Search statements prepare', async () => {
    const begin = transaction(fixture, 'none') + '\n';
    const end = '\nCOMMIT;';
    const census = censusSql(async sql => {
      assert.ok(sql.startsWith(begin) && sql.endsWith(end));
      const statement = sql.slice(begin.length, -end.length);
      psql(`PREPARE diag_census AS\n${statement}\nDEALLOCATE diag_census;`, 'census SQL');
      return '"api"';
    }, fixture);
    await census.sample();
    await census.normalize(longTokens[0]);
    await census.counts(ranked, 224);
    await census.matches(longTokens, 224, false);
    await census.matches(longTokens, 224, true);
  });

  await t.test('V2 selects the singleton and matches V1 frequency and rank ordering', () => {
    psql(`
      INSERT INTO organizations (organization_id, name) VALUES ('${organization}', 'Test Organization');
      INSERT INTO accounts (id, email, password_hash) VALUES ('${account}', 'member@example.com', 'unused');
      INSERT INTO users (organization_id, id, account_id, name, role)
        VALUES ('${organization}', '${sender}', '${account}', 'Test Member', 'owner');
      INSERT INTO channels (organization_id, id, name, visibility)
        VALUES ('${organization}', '${channelId}', 'Test Channel', 'public');
      INSERT INTO messages (organization_id, id, channel_id, seq, sender, client_message_id, body)
        VALUES ('${organization}', '${message}', '${channelId}', 1, '${sender}', gen_random_uuid(), 'api');
      INSERT INTO message_search_terms (organization_id, channel_id, term, created_at, message_id)
        SELECT organization_id, channel_id, 'api', created_at, id FROM messages WHERE id = '${message}';
    `, 'seed driver frequency');
    for (const variant of ['V1', 'V2'] as const) {
      const inputs = [['api'], ['api', 'zzz', 'aaa'], ['api', 'aaa', 'zzz']];
      const calls = inputs.map(candidates => execute(fixture, 1, candidates, candidates, variant) + ';');
      const output = psql([prepare(selectionSql(pages, variant), variant), ...calls, 'DEALLOCATE diag_page;'].join('\n'),
        `${variant} driver selection`);
      assert.deepEqual(output.split('\n'), ['api', 'zzz', 'aaa'], variant);
    }
  });
});
