// DIAGNOSTIC / NOT EVIDENCE — Issue #519's idle D-100 Channel-list counts.
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { outsideCheckout } from '../../harness-core/checkout.ts';
import { hostRecord } from '../../harness-core/host-record.ts';
import { formatHostBusy } from '../../launcher/host-busy.ts';
import { buildFixture } from '../../move/fixture.ts';
import { plan } from '../../move/plan.ts';
import { command, docker, startStack, type Stack } from '../../slice5/stack.ts';
import { composePlacement, verifyContainer, type Placement, type VerifyPlacement } from '../../slice5/ubuntu-placement.ts';
import { bench, exec, scope, type Artifacts } from './counts-explain-bench.ts';
import { captureErrorDetail } from './counts-explain-error.ts';
import { percentiles, summarizePlans } from './counts-explain-plan.ts';
import { appOptions, appRole, autoExplainSql, checkRole, enableForceRls, parseSerial, queryInputs, roleCheck, serialSql } from './counts-explain-sql.ts';
import { extractListCounts } from './probe.ts';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
function psql(stack: Stack, input: string, signal: AbortSignal) {
  const child = exec('docker', [
    'exec', '-i', '-e', 'PGPASSWORD', '-e', `PGOPTIONS=${appOptions}`,
    '-e', 'LC_ALL=C', stack.db, 'psql', '-h', '127.0.0.1', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', appRole, '-d', 'fukulow',
    '-f', '/dev/stdin',
  ], { env: { ...process.env, PGPASSWORD: stack.env.LOAD_APP_PASSWORD },
    signal, timeout: 120_000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' });
  child.child.stdin!.on('error', () => {});
  child.child.stdin!.end(input);
  return child;
}

function artifactsFor(dir: string): Artifacts {
  const write = (file: string, contents: string) => writeFileSync(join(dir, file), contents, { mode: 0o600 });
  return {
    text: (file, contents) => write(file, (contents.includes(scope) ? '' : scope + '\n') + contents),
    json: (file, contents) => write(file, JSON.stringify({ scope, ...contents }, null, 2) + '\n'),
  };
}

function cleanup(project: string) {
  const filter = ['--filter', `label=com.docker.compose.project=${project}`];
  for (const kind of ['container', 'volume', 'network']) {
    const ids = docker(kind, 'ls', ...(kind === 'container' ? ['-a'] : []), '-q', ...filter).split('\n').filter(Boolean);
    if (ids.length) docker(kind, 'rm', ...(kind === 'container' ? ['-f', '-v'] : []), ...ids);
  }
}

const ms = (value: number) => value.toFixed(3);
const pair = (stats: ReturnType<typeof percentiles>) => `${ms(stats.median)} / ${ms(stats.p95)}`;

async function main() {
  const { values } = parseArgs({ options: { smoke: { type: 'boolean' }, image: { type: 'string' }, 'runs-dir': { type: 'string' } } });
  const smoke = values.smoke ?? false;
  if (!values.image || !values['runs-dir']) throw new Error('Usage: counts-explain.ts --runs-dir SHARED_RUNS_DIR --image LOCAL_APP_IMAGE [--smoke]');
  if (!smoke && platform() !== 'linux') throw new Error('D-100 requires the Ubuntu placement. Use --smoke on Mac.');
  const runsDir = resolve(values['runs-dir']);
  if (!outsideCheckout(runsDir, repo)) throw new Error('--runs-dir must be outside the checkout');
  const busy = join(runsDir, 'HOST-BUSY');
  const id = randomUUID();
  const project = `counts-explain-${id}`;
  const composeProject = `${project}-db`;
  const claim = formatHostBusy(project, ['519-counts-explain'], new Date(), id);
  try { writeFileSync(busy, claim, { flag: 'wx', mode: 0o600 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`HOST-BUSY exists at ${busy}`);
    throw error;
  }
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let scratch: string | undefined, artifacts: Artifacts | undefined, stackStarted = false;
  let stage = 'preflight';
  try {
    if (docker('ps', '-q')) throw new Error('Docker containers are already running');
    const git = (...args: string[]) => command('git', ['-C', repo, ...args]);
    const sha = git('rev-parse', 'HEAD');
    const [appImage, revision] = JSON.parse(docker('image', 'inspect', '--format',
      '[{{json .Id}},{{json (index .Config.Labels "org.opencontainers.image.revision")}}]', values.image)) as string[];
    if (revision !== sha) throw new Error('App image revision label must match the checkout HEAD');
    const sqlPath = 'server/src/messages/unread/counts.rs';
    const sql = extractListCounts(git('show', `${sha}:${sqlPath}`));
    const pgImage = /\n  db:\n    image: (\S+)/.exec(readFileSync(join(repo, 'load/compose.yml'), 'utf8'))?.[1];
    if (!pgImage) throw new Error('No PostgreSQL image in load/compose.yml');
    const dir = join(runsDir, `519-counts-explain${smoke ? '-smoke' : ''}-${id}`);
    mkdirSync(dir, { mode: 0o700 });
    artifacts = artifactsFor(dir);
    console.log(`${scope} · ${dir}`);
    scratch = mkdtempSync(join(platform() === 'darwin' ? '/private/tmp' : tmpdir(), 'counts-explain-'));
    const placements: Placement[] = [];
    const verify: VerifyPlacement | undefined = platform() === 'linux' ? (name, role) => verifyContainer(name, role, entry => {
      placements.push(entry);
      artifacts!.json('placement.json', { containers: placements });
    }) : undefined;
    if (!verify) artifacts.json('placement.json', { mode: 'Mac Docker VM, unpinned smoke', containers: [] });
    const before = hostRecord(dir);
    artifacts.json('host.json', { before });
    artifacts.json('source.json', { sha, appImage, pgImage, node: process.version, smoke });
    artifacts.text('list-counts.sql', `-- ${scope}\n${sql};\n`);
    const p = plan(smoke);
    const size = smoke ? 2 : 100;
    stage = 'stack launch';
    abort.signal.throwIfAborted();
    stackStarted = true;
    const stack = await startStack({ id: 'db', project, source: repo, image: appImage, privateDir: scratch,
      burst: p.burst, refill: p.refill, labels: { 'io.fukulow.counts-explain': id }, port: '0', diagnostic: true,
      ...(verify && { ubuntu: { placement: composePlacement, verify, verifyMigration: true } }) });
    stage = 'fixture seed';
    const started = performance.now();
    abort.signal.throwIfAborted();
    const fixture = await buildFixture(stack, p, { part: 'D', size, round: 1, arm: 'baseline' });
    const seedMs = performance.now() - started;
    console.log(`${scope} · D-${size} seed ${(seedMs / 1000).toFixed(1)}s`);
    stack.dc('stop', 'app');
    stage = 'role and fixture check';
    abort.signal.throwIfAborted();
    enableForceRls(stack);
    const query = queryInputs(stack, fixture.data, sql);
    const runSql = (input: string) => psql(stack, input, abort.signal);
    const checked = await runSql(`${query.begin}
${roleCheck(query.organization)}
SELECT json_build_object('version', version(), 'settings', (SELECT json_object_agg(name, json_build_object(
  'setting', setting, 'unit', unit, 'source', source) ORDER BY name) FROM pg_settings));
COMMIT;
SELECT fukulow_current_org() IS NULL;
`);
    const [, role, settings, localCleared] = checked.stdout.trim().split('\n');
    if (localCleared !== 't') throw new Error('Organization context did not clear after COMMIT');
    artifacts.json('postgres.json', { ...JSON.parse(settings), role: checkRole(role, query.organization),
      imageId: docker('inspect', '--format', '{{.Image}}', stack.db), organizationContextCleared: true });
    stage = 'serial plans';
    const runs = smoke ? 3 : 20;
    const serial = parseSerial((await runSql(serialSql(query, runs))).stdout, runs, query.channels.length);
    serial.plans.forEach(({ plan, ms }, i) => artifacts!.json(`plan-${String(i + 1).padStart(2, '0')}.json`, { plan: [plan], psqlMs: ms }));
    const { organization, member, revision: membershipRevision, channels, topics, mentionRows } = query;
    const { unread, mentionUnread, plainMs, prepared } = serial;
    artifacts.json('fixture.json', { fixture: `D-${size}-r1-baseline`, seedMs, organization, member, membershipRevision,
      visibleChannels: channels.length, channels, topics, unread, mentionUnread, mentionRows });
    const analysis = summarizePlans(serial.plans.map(row => row.plan));
    const explainClient = percentiles(serial.plans.map(row => row.ms));
    const plainClient = percentiles(plainMs);
    artifacts.json('plan-summary.json', { ...analysis, explainClient, plainClient, plainMs, prepared });
    stage = 'auto_explain';
    const autoSettings = {
      session_preload_libraries: 'auto_explain', 'auto_explain.log_min_duration': '0',
      'auto_explain.log_analyze': 'on', 'auto_explain.log_buffers': 'on', 'auto_explain.log_timing': 'on',
      'auto_explain.log_nested_statements': 'on', 'auto_explain.log_verbose': 'on',
      'auto_explain.log_settings': 'on', 'auto_explain.log_format': 'json',
    };
    try {
      stack.sql(Object.entries(autoSettings).map(([key, value]) => `ALTER ROLE ${appRole} SET ${key} = '${value}';`).join('\n'));
      const auto = (await runSql(autoExplainSql(query))).stderr;
      artifacts.text('auto-explain.log', auto);
      if (!auto.includes('WITH unread_topics') || !auto.includes('Actual Total Time') || !auto.includes('Shared Hit Blocks'))
        throw new Error('auto_explain did not capture the counts plan');
    } finally {
      stack.sql(Object.keys(autoSettings).map(key => `ALTER ROLE ${appRole} RESET ${key};`).join('\n'));
    }
    stage = 'pgbench';
    const levels = await bench(stack, pgImage, scratch, query, smoke ? 2 : 30, artifacts, abort.signal, verify);
    artifacts.json('host.json', { before, after: hostRecord(dir) });
    artifacts.text('summary.md', `# ${scope}

Issue #519 · \`${sha}\` · D-${size}-r1-baseline${smoke ? ' smoke' : ''}

- Seed ${(seedMs / 1000).toFixed(1)} s. Post-seed through capture ${((performance.now() - started - seedMs) / 1000).toFixed(1)} s.
- Hot reader \`${member}\` in Organization \`${organization}\`, revision ${membershipRevision}.
- ${channels.length} visible Channels, ${topics} Topics, ${unread} unread Messages, ${mentionUnread} unread Mentions (${mentionRows} stored Mention rows for the reader).
- \`${appRole}\` login, FORCE RLS on counts tables, REPEATABLE READ READ ONLY, transaction-local Organization context. App stopped after seed.
- PostgreSQL placement ${verify ? `CPUs ${composePlacement.cpuset} in \`${composePlacement.cgroup_parent}\`` : 'unpinned Mac Docker VM'}.

## Serial counts timings

One plain warm-up, then ${runs} EXPLAIN and plain pairs in alternating order on one connection (prepared, plan_cache_mode=auto). Latencies are median / p95 in ms.

| Measurement | ms |
|---|---:|
| EXPLAIN execution (server) | ${pair(analysis.executionMs)} |
| EXPLAIN (psql) | ${pair(explainClient)} |
| Plain execution (psql) | ${pair(plainClient)} |

The EXPLAIN/plain client median ratio is ${(explainClient.median / plainClient.median).toFixed(2)}×. It includes the different result payloads and planning. auto_explain.log captures the sixth execution on a separate prepared connection, after five warm-ups, with per-node timings and nested statement logging. At that execution PostgreSQL can choose between a custom and a generic plan.

### Plan attribution

| Bucket | Exclusive ms median / p95 |
|---|---:|
${analysis.buckets.map(row => `| ${row.bucket} | ${pair(row.exclusiveMs)} |`).join('\n')}

Exclusive time subtracts children's loop-weighted times from each node's loop-weighted time. The materialized unread-Topic CTE is deducted from its scan when there is one consumer. Rounded loop averages and SubPlan accounting can leave signed residuals. Buffers are inclusive and already accumulated across loops.

Nodes with visible RLS expressions account for ${pair(analysis.rlsHostingNodesMs)} ms of exclusive time (median / p95). This includes the other work of those nodes. PostgreSQL provides no separate policy timer.

| Top nodes by median exclusive time | Bucket | Runs | Exclusive ms median / p95 | Loops median / p95 | Shared hits median / p95 | Shared reads median / p95 |
|---|---|---:|---:|---:|---:|---:|
${analysis.nodes.slice(0, 10).map(row => `| ${row.description} | ${row.bucket} | ${row.runs} | ${pair(row.exclusiveMs)} | ${pair(row.loops)} | ${pair(row.inclusiveBuffers['Shared Hit'])} | ${pair(row.inclusiveBuffers['Shared Read'])} |`).join('\n')}

plan-summary.json has full paths and per-node buffer distributions. Paths that differ across plans have separate rows.

## pgbench

Each transaction has one prepared counts call plus BEGIN, Organization context and COMMIT. pgbench -M prepared binds each :var occurrence to a separate positional parameter, which can affect generic planning where the product query reuses parameters. CPU is the PostgreSQL container's cgroup usage delta across each run, including connection and client-container setup and teardown. The client runs separately from PostgreSQL${verify ? ' on the harness client cpuset' : ' in the unpinned Mac Docker VM'}.

| Clients | TPS | Latency avg ms | p50 ms | p95 ms | PostgreSQL cores | CPU ms/call |
|---:|---:|---:|---:|---:|---:|---:|
${levels.map(row => `| ${row.clients} | ${row.tps.toFixed(1)} | ${ms(row.latencyMs)} | ${ms(row.latency.median)} | ${ms(row.latency.p95)} | ${ms(row.dbCores)} | ${ms(row.cpuMsPerCall)} |`).join('\n')}
`);
  } catch (error) {
    const detail = captureErrorDetail(error);
    artifacts?.text('summary.md', `# ${scope}\n\nCapture stopped during ${stage}. ${detail}\n`);
    throw new Error(`${stage}: ${detail}`);
  } finally {
    try {
      try {
        if (stackStarted) cleanup(composeProject);
      } finally {
        if (readFileSync(busy, 'utf8') !== claim) throw new Error('HOST-BUSY ownership changed');
        rmSync(busy);
      }
    } finally {
      if (scratch) rmSync(scratch, { force: true, recursive: true });
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  }
}

await main().catch(error => {
  console.error(`${scope} · ${captureErrorDetail(error)}`);
  process.exitCode = 1;
});
