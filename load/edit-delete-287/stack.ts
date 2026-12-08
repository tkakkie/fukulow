import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { docker } from '../first-paint-1487/docker.ts';
import { boundedExec } from '../reactions-629/bounded-exec.ts';
import { archiveRuntime } from '../reactions-629/runner-stack.ts';
import { verifyStackContainer } from '../reactions-629/ubuntu-placement.ts';
import { startStack } from '../slice5/stack.ts';
import { composePlacement, type Placement } from '../slice5/ubuntu-placement.ts';
import { revision } from './pins.ts';
import { resources, s6 } from './plan.ts';
import { ownedProject, projectLabel } from './cleanup.ts';

const exec = promisify(execFile);
const limits = [[resources.appCpu, resources.appMemoryGiB], [resources.dbCpu, resources.dbMemoryGiB]];
export type RunStack = Awaited<ReturnType<typeof startStack>>;
export type Restore = (organization: string, diagnostic?: boolean) => Promise<string>;

export function configureCompose(contents: string, database: string, measured: boolean) {
  const parts = contents.split(/(?=^  (?:app|migrate|db):\n)/m);
  assert.equal(parts.length, 4);
  const settings = ([cpu, memory]: number[]) => `    cpus: ${cpu}\n    mem_limit: ${memory}g\n`;
  parts[1] = parts[1].replace('  app:\n', '  app:\n' + settings(limits[0]));
  parts[3] = parts[3].replace('  db:\n', '  db:\n' + settings(limits[1]));
  if (measured) parts[3] = parts[3].replace(/^    image: .*$/m, `    image: ${database}`);
  return parts.join('');
}

export function verifyAppSettings(env: string[]) {
  const overrides = ['FUKULOW_DB_MAX_CONNECTIONS', 'FUKULOW_DB_ACQUIRE_TIMEOUT_MS',
    'FUKULOW_DB_SEND_CONNECTIONS', 'FUKULOW_DB_SEND_PREFLIGHT_CONNECTIONS'];
  if (env.some(pair => overrides.some(key => pair.startsWith(key + '='))) ||
    !env.includes(`FUKULOW_SEND_BURST=${s6.initial}`) || !env.includes(`FUKULOW_SEND_REFILL_PER_SECOND=${s6.refillPerSecond}`))
    throw new Error('Pool or S6 configuration drifted from default settings');
}

export async function withStack<T>(options: {scratch: string; app: string; db?: string; signal: AbortSignal;
  record: (data: object) => void; owner?: string}, action: (stack: RunStack, saveSnapshot: () => Promise<void>, restore: Restore) => Promise<T>) {
  const {scratch, app, db, signal, record} = options;
  const source = join(scratch, 'runtime');
  archiveRuntime(revision, source, Boolean(db));
  const compose = join(source, 'load/compose.yml');
  writeFileSync(compose, configureCompose(readFileSync(compose, 'utf8'), db ?? '', Boolean(db)));
  const owner = options.owner ?? randomUUID();
  const owned = ownedProject(owner);
  const verify = (container: string, role: Placement['role']) => verifyStackContainer(container, role, placement => record({placement}));
  const archive = join(scratch, 'fixture.tar');
  signal.throwIfAborted();
  return owned.run(async () => {
    const stack = await startStack({project: `ed287-${owner}`, id: 'stack', source, image: app, privateDir: scratch,
      labels: {[projectLabel]: owner}, port: '0', burst: s6.initial, refill: s6.refillPerSecond,
      dbOptions: ['-c', 'log_autovacuum_min_duration=0', '-c', 'log_timezone=UTC', '-c', 'log_parameter_max_length=0',
        '-c', 'log_line_prefix=%m [%c] %u %d | ', '-c', 'max_connections=64',
        '-c', 'checkpoint_timeout=5min', '-c', 'max_wal_size=1GB'],
      ...(db && {ubuntu: {placement: composePlacement, verify, verifyMigration: true}})});
    const volume = owned.ids('volume').find(name => name.endsWith('_db-data'));
    assert.ok(volume && owned.ids('container').length === 3);
    for (const container of [stack.app, stack.dc('ps', '--all', '-q', 'migrate')]) {
      assert.equal(docker(['inspect', '--format', '{{.Image}}', container]), app);
    }
    const dbImage = docker(['inspect', '--format', '{{.Image}}', stack.db]);
    if (db) assert.equal(dbImage, db);
    const raw = docker(['inspect', '--format', '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}}', stack.app, stack.db]);
    assert.equal(raw, limits.map(([cpu, memory]) => `${cpu * 1e9} ${memory * 1024 ** 3}`).join('\n'));
    verifyAppSettings(JSON.parse(docker(['inspect', '--format', '{{json .Config.Env}}', stack.app])));
    record({app, db: dbImage, limits: resources, owner, ...(db && {sharedAppAndDbCpuSet: composePlacement.cpuset})});
    const copy = async (program: string) => {
      signal.throwIfAborted();
      assert.equal(docker(['volume', 'inspect', '--format', `{{index .Labels "${projectLabel}"}}`, volume]), owner);
      await boundedExec('docker', ['run', '--rm', '--pull', 'never', '--network', 'none', '--label', owned.label,
        '--mount', `type=volume,src=${volume},dst=/db`, '--mount', `type=bind,src=${scratch},dst=/scratch`,
        '--entrypoint', 'sh', dbImage, '-ec', program],
        {now: () => performance.now(), deadline: performance.now() + 30 * 60_000, signal});
    };
    const composeExec = async (...args: string[]) => {
      await exec('docker', [...stack.compose, ...args], {env: stack.env, signal, timeout: 100_000});
    };
    const stop = async () => {
      signal.throwIfAborted();
      await composeExec('stop', '-t', '30', 'app');
      await composeExec('stop', '-t', '75', 'db');
      assert.equal(docker(['inspect', '--format', '{{.State.ExitCode}}', stack.db]), '0', 'PostgreSQL must shut down cleanly');
    };
    const start = async (service: 'app' | 'db') => {
      await composeExec('up', '-d', '--no-deps', '--pull', 'never', '--wait', '--wait-timeout', '90', service);
      if (db) verify(stack[service], 'server');
    };
    return action(stack, async () => {
      await stop();
      await copy('test ! -e /scratch/fixture.tar && tar -C /db -cf /scratch/fixture.tar .');
      record({snapshotBytes: statSync(archive).size});
    }, async (organization, diagnostic = false) => {
      assert.match(organization, /^[a-f0-9-]{36}$/);
      await stop();
      await copy('test -s /scratch/fixture.tar && find /db -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + && tar -C /db -xf /scratch/fixture.tar');
      await start('db');
      if (diagnostic) stack.sql(`CREATE EXTENSION pg_walinspect;
        ALTER ROLE fukulow_app SET log_min_duration_statement = 0;`);
      await composeExec('run', '--rm', '--no-deps', '--pull', 'never', '--entrypoint', 'fukulow-server',
        'migrate', 'rotate-history-generation', organization);
      const generation = stack.sql(`SELECT history_generation FROM organizations WHERE organization_id = '${organization}'`);
      assert.match(generation, /^[a-f0-9-]{36}$/);
      await start('app');
      stack.base = `http://${stack.dc('port', 'app', '8080')}`;
      record({restore: {generation, diagnostic}});
      return generation;
    });
  });
}
