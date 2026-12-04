// Paired #1370-shaped Mac diagnostic. The Ubuntu capture needs its own go.
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { platform } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { outsideCheckout } from '../../harness-core/checkout.ts';
import { hostRecord } from '../../harness-core/host-record.ts';
import { extractListCounts, logLatenciesMs, pgbench } from './probe.ts';
import { percentiles, summarizePlans } from './setwise-plan.ts';
import { autoExplainSql, parseSerial, serialSql } from './setwise-serial.ts';

const scope = 'DIAGNOSTIC / NOT EVIDENCE';
const repo = fileURLToPath(new URL('../../..', import.meta.url));
const read = (file: string) => readFileSync(join(repo, file), 'utf8');
const sqlPath = 'server/src/messages/unread/counts.rs';
const frozen = 'server/src/messages/tests/unread/counts_pre_setwise.sql';
const image = /\n  db:\n    image: (\S+)/.exec(read('load/compose.yml'))?.[1];
const relations = ['topics', 'channel_read_positions', 'topic_read_positions', 'channel_message_sequences',
  'message_append_counts', 'message_count_corrections', 'message_mentions'];
const role = 'fukulow_app';
const pgOptions = '-c statement_timeout=10s -c jit=off -c plan_cache_mode=auto';
const exec = promisify(execFile);

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { smoke: { type: 'boolean' } } });
  const out = positionals.length === 1 ? resolve(positionals[0]) : '';
  if (!out || !outsideCheckout(out, repo)) throw new Error('Supply a new output directory outside the checkout');
  if (platform() !== 'darwin') throw new Error('This driver runs the local Mac comparison');
  if (!image) throw new Error('PostgreSQL image missing from load/compose.yml');
  const context = await exec('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
  if (!context.stdout.trim().startsWith('unix://') || process.env.DOCKER_HOST || process.env.DOCKER_CONTEXT)
    throw new Error('Use the local Docker default endpoint');
  const arms = { before: read(frozen).trim(), after: extractListCounts(read(sqlPath)) };
  const sha = (await exec('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();
  const base = (await exec('git', ['show', `9146fcab:${sqlPath}`], { cwd: repo })).stdout;
  if (arms.before !== extractListCounts(base)) throw new Error('Frozen SQL differs from the H3 base');
  mkdirSync(out, { mode: 0o700 });
  const write = (file: string, value: string) => writeFileSync(join(out, file), value, { mode: 0o600 });
  const json = (file: string, value: object) => write(file, JSON.stringify({ scope, ...value }, null, 2) + '\n');
  const name = `fukulow-519-setwise-${randomUUID()}`;
  const secret = randomUUID();
  const env = { ...process.env, POSTGRES_PASSWORD: secret, PGPASSWORD: secret };
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  async function docker(args: string[], input?: string, timeout = 120_000) {
    const command = exec('docker', args, { env, timeout, signal: abort.signal, maxBuffer: 32 * 1024 * 1024 });
    // Avoid printing a failed invocation's input or environment.
    command.child.stdin?.on('error', () => {});
    command.child.stdin?.end(input);
    try {
      return await command;
    } catch (error) {
      const detail = (error as { stderr?: string }).stderr?.replaceAll(secret, '[redacted]').trim();
      throw new Error(`Docker ${args[0]} failed${detail ? ` (${detail})` : ''}`);
    }
  }
  const psql = (sql: string, app = false) => docker(
    ['exec', '-i', '-e', 'PGPASSWORD', '-e', 'LC_ALL=C', ...(app ? ['-e', `PGOPTIONS=${pgOptions}`] : []),
      name, 'psql', '-h', '127.0.0.1', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', app ? role : 'postgres',
      '-d', 'fukulow', '-f', '/dev/stdin'], sql);

  try {
    const host = hostRecord(out);
    console.log(`${scope} · ${out}`);
    await docker(['run', '-d', '--rm', '--name', name, '--network', 'none', '-e', 'POSTGRES_PASSWORD',
      '-e', 'POSTGRES_DB=fukulow', image, '-c', 'shared_preload_libraries=pg_stat_statements',
      '-c', 'pg_stat_statements.track=all']);
    for (let i = 0; ; i++) {
      try {
        if ((await psql('SELECT 1;')).stdout.trim() === '1') break;
      } catch (error) {
        if (i === 29 || abort.signal.aborted) throw error;
      }
      await setTimeout(1000, undefined, { signal: abort.signal });
    }
    const migrations = readdirSync(join(repo, 'server/migrations')).filter(f => f.endsWith('.sql')).sort();
    await psql(migrations.map(f => `BEGIN;\n${read(`server/migrations/${f}`)}\nCOMMIT;`).join('\n'));
    const seed = read('load/sql-probes/519-unread-counts/sql/setwise-seed.sql');
    await psql(`BEGIN; SET LOCAL setwise.large=off;\n${seed}\nCOMMIT;\nVACUUM (FREEZE, ANALYZE);\nCHECKPOINT;`);
    await psql(`BEGIN; SET LOCAL fukulow.app_password='${secret}';
      ${read('deploy/db-roles.sql')}
      ${read('deploy/db-role-settings.sql')}
      ${read('deploy/db-grants.sql')}
      ${relations.map(table => `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`).join('\n')}
      COMMIT;`);
    const { stdout: input } = await psql(`SELECT json_build_object(
      'org', md5('setwise-org-1')::uuid, 'reader', md5('setwise-member-1-2')::uuid,
      'channels', (SELECT array_agg(id ORDER BY lower(name COLLATE "C"), id)::text FROM channels),
      'topics', (SELECT count(*) FROM topics),
      'appendRows', (SELECT count(*) FROM message_append_counts));`);
    const { org, reader, channels, topics, appendRows } = JSON.parse(input);
    if (topics !== 108 || appendRows !== 216 || channels.slice(1, -1).split(',').length !== 200)
      throw new Error('D-100 fixture differs');
    const begin = `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT set_config('fukulow.organization_id', '${org}', true);`;
    const checked = await psql(`${begin}
      SELECT current_user = '${role}' AND NOT (rolsuper OR rolbypassrls)
        AND current_setting('jit')='off' AND current_setting('plan_cache_mode')='auto'
        AND fukulow_current_org() = '${org}'
        AND (SELECT count(*) = ${relations.length} FROM pg_class
          WHERE relnamespace = 'public'::regnamespace AND relname IN (${relations.map(r => `'${r}'`).join(',')})
            AND relforcerowsecurity AND row_security_active(oid))
      FROM pg_roles WHERE rolname = current_user;
      SELECT json_object_agg(name, setting) FROM pg_settings;
      COMMIT;
      SELECT fukulow_current_org() IS NULL;`, true);
    const [, access, settings, cleared] = checked.stdout.trim().split('\n');
    if (access !== 't' || cleared !== 't') throw new Error('App role RLS or Organization context differs');
    json('conditions.json', { sha, image, imageId: (await docker(['inspect', '-f', '{{.Image}}', name])).stdout.trim(),
      node: process.version, host, smoke: values.smoke ?? false, settings: JSON.parse(settings),
      org, reader, channels, topics, appendRows, role, forceRls: relations, localContextCleared: true,
      cache: 'VACUUM FREEZE ANALYZE, warm before each serial arm',
      transport: 'TCP loopback, psql and pgbench in the unpinned local PostgreSQL container' });

    const bindNames = ['org', 'reader', 'revision', 'channels'];
    const binds = [org, reader, '0', channels];
    const summaries = [];
    for (const [arm, sql] of Object.entries(arms)) {
      write(`${arm}.sql`, sql + ';\n');
      const query = { begin, prepare: `PREPARE list_counts(uuid,uuid,bigint,uuid[]) AS ${sql};`,
        execute: `EXECUTE list_counts(${binds.map(value => `'${value}'`).join(',')});` };
      const runs = values.smoke ? 3 : 20;
      const serial = parseSerial((await psql(serialSql(query, runs), true)).stdout, runs, 200);
      if (serial.unread !== 1208 || serial.mentionUnread !== 1100) throw new Error(`${arm}: D-100 reader counts differ`);
      json(`${arm}-plans.json`, serial);
      const summary = { arm, plainMs: percentiles(serial.plainMs), ...summarizePlans(serial.plans.map(row => row.plan)),
        explainedMs: percentiles(serial.plans.map(row => row.ms)), prepared: serial.prepared };
      summaries.push(summary);
      console.log(arm, 'serial plain ms', summary.plainMs);
      const autoSettings = { session_preload_libraries: 'auto_explain', 'auto_explain.log_min_duration': '0',
        'auto_explain.log_analyze': 'on', 'auto_explain.log_buffers': 'on', 'auto_explain.log_timing': 'on',
        'auto_explain.log_nested_statements': 'on', 'auto_explain.log_verbose': 'on',
        'auto_explain.log_settings': 'on', 'auto_explain.log_format': 'json' };
      try {
        await psql(Object.entries(autoSettings).map(([key, value]) => `ALTER ROLE ${role} SET ${key}='${value}';`).join('\n'));
        const capture = (await psql(autoExplainSql(query), true)).stderr;
        if (!capture.includes('Actual Total Time') || !capture.includes('Shared Hit Blocks'))
          throw new Error('auto_explain did not capture the plan');
        write(`${arm}-auto-explain.log`, capture);
      } finally {
        await psql(Object.keys(autoSettings).map(key => `ALTER ROLE ${role} RESET ${key};`).join('\n'));
      }
      const prepared = sql.replace(/\$([1-4])\b/g, (_, n: string) => ':' + bindNames[Number(n) - 1]);
      const script = `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT set_config('fukulow.organization_id', :org, true);
${prepared};
COMMIT;
`;
      write(`${arm}.pgb`, script);
      await docker(['exec', '-i', name, 'sh', '-c', `cat > /tmp/${arm}.pgb`], script);
    }
    json('serial-summary.json', { arms: summaries });
    const levels = [];
    const seconds = values.smoke ? 2 : 30;
    for (const [i, clients] of [1, 4, 8, 16].entries()) {
      const order = i % 2 === 0 ? ['before', 'after'] : ['after', 'before'];
      for (const arm of order) {
        const key = `${arm}-${clients}`;
        const { stdout, stderr } = await docker(['exec', '-e', 'PGPASSWORD', '-e', `PGOPTIONS=${pgOptions}`,
          '-e', 'LC_ALL=C', '-w', '/tmp', name, 'pgbench', '-n', '-h', '127.0.0.1', '-U', role, '-d', 'fukulow',
          '-M', 'prepared', '-c', String(clients), '-j', String(clients), '-T', String(seconds),
          '-f', `${arm}.pgb`, '--log', `--log-prefix=${key}`,
          ...bindNames.flatMap((n, j) => ['-D', `${n}=${binds[j]}`])], undefined, (seconds + 20) * 1000);
        write(`${key}-pgbench.log`, stdout + '\n' + stderr);
        const raw = (await docker(['exec', '-w', '/tmp', name, 'sh', '-c', `cat ${key}.*`])).stdout;
        write(`${key}-transactions.log`, raw);
        const reported = pgbench(stdout);
        const samples = logLatenciesMs(raw);
        if (!reported.transactions || reported.transactions !== samples.length ||
            !/^number of failed transactions: 0\b/m.test(stdout)) throw new Error(`${key}: pgbench log or errors differ`);
        const { latencyMs: meanMs, ...rates } = reported;
        const result = { arm, clients, seconds, ...rates, meanMs, latencyMs: percentiles(samples) };
        levels.push(result);
        console.log(result);
      }
    }
    json('pgbench-summary.json', { levels, hostAfter: hostRecord(out) });
  } finally {
    const cleanup = spawnSync('docker', ['rm', '-fv', name], { encoding: 'utf8', timeout: 10_000 });
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    if (cleanup.status !== 0 && !cleanup.stderr?.includes('No such container'))
      throw new Error('Could not remove the disposable PostgreSQL container');
  }
}

await main().catch(error => {
  console.error(`${scope} · ${error.message}`);
  process.exitCode = 1;
});
