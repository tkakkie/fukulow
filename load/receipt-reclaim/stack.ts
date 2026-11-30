import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { measurementSlice } from '../harness-core/frequency-layout.ts';
import { cpuList, type CpuSets } from '../harness-core/cpusets.ts';
import { setupOptions, tcpReadinessArgs, waitReady } from '../harness-core/postgres.ts';
import { macRunLabel } from './mac-host.ts';
import { SqlSession } from './sql.ts';

const exec = promisify(execFile);
const label = 'io.fukulow.load=receipt-reclaim-883';
export const workloadLabel = label;
const pinnedPg = /^    image: (postgres:\S+)$/m.exec(readFileSync('load/compose.yml', 'utf8'))?.[1];
if (!pinnedPg) throw new Error('Pinned load PostgreSQL image not found');
const pgImage: string = pinnedPg;

export function stack(out: string, image: string, sets?: CpuSets, runLabel?: string) {
  const project = 'receipt-reclaim-' + randomUUID();
  const override = join(out, 'compose.json');
  const serverPlacement = sets ? { cpuset: cpuList(sets.server), cgroup_parent: measurementSlice } : {};
  const labels = runLabel === undefined ? [label] : [label, `${macRunLabel}=${runLabel}`];
  const service = { ...serverPlacement, labels };
  writeFileSync(override, JSON.stringify({ services: {
    db: { ...service, volumes: ['receipt-data:/var/lib/postgresql'] },
    migrate: service,
    app: { ...service, environment: { FUKULOW_RECEIPT_PURGE_MEASUREMENT: '1' } },
  }, volumes: { 'receipt-data': {} } }));
  const sqlLabel = `io.fukulow.receipt-reclaim.project=${project}`;
  const password = randomUUID();
  const env = { ...process.env, LOAD_PROJECT: project, LOAD_PORT: '0', LOAD_DB_PASSWORD: password,
    LOAD_APP_PASSWORD: randomUUID(), LOAD_SETUP_TOKEN: randomUUID(), LOAD_APP_IMAGE: image, LOAD_SERVER_SOURCE: process.cwd() };
  const base = ['compose', '--env-file', '/dev/null', '-p', project, '-f', 'load/compose.yml', '-f', override];
  const docker = async (args: string[], timeout = 120_000) => {
    try {
      const result = await exec('docker', args, { env, timeout, maxBuffer: 64 * 1024 * 1024 });
      return result.stdout.trim();
    } catch {
      throw new Error(`Docker ${args[0]} ${args[0] === 'compose' ? args[base.length] : ''} failed`.trim());
    }
  };
  const dc = (...args: string[]) => docker([...base, ...args]);

  return {
    async prepare() {
      await dc('up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '60', 'db');
      const check = tcpReadinessArgs([...base, 'exec', '-T', 'db']);
      await waitReady(() => spawnSync('docker', check, { env, timeout: 2000, stdio: 'ignore' }).status === 0);
      await dc('run', '--rm', '--no-deps', '--pull', 'never', 'migrate');
      await dc('up', '--no-start', '--no-deps', '--no-build', '--pull', 'never', 'app');
      const app = await dc('ps', '-aq', 'app');
      const db = await dc('ps', '-q', 'db');
      if (!app || !db) throw new Error('Missing disposable containers');
      if (sets) {
        const placement = await docker(['inspect', '--format', '{{.HostConfig.CpusetCpus}} {{.HostConfig.CgroupParent}}', app, db]);
        if (placement !== [app, db].map(() => `${cpuList(sets.server)} ${measurementSlice}`).join('\n'))
          throw new Error('Unexpected server container CPU placement');
      }
      return { app, db };
    },
    sql(purpose: string, measured: boolean): Pick<SqlSession, 'query' | 'stop'> {
      const options = '-c timezone=UTC -c statement_timeout=100ms';
      const placement = sets ? ['--cpuset-cpus', cpuList(sets.client), '--cgroup-parent', measurementSlice] : [];
      return new SqlSession(['run', '--rm', '-i', '--pull', 'never', ...labels.flatMap(value => ['--label', value]),
        '--label', sqlLabel, ...placement, '--network', `${project}_default`, '--env', 'PGPASSWORD', '--env', 'PGOPTIONS',
        '--entrypoint', 'psql', pgImage, '-XqAt', '-v', 'VERBOSITY=verbose', '-h', 'db', '-U', 'fukulow', '-d', 'fukulow'],
      { ...env, PGPASSWORD: password, PGOPTIONS: (measured ? options : setupOptions(options)) + ` -c application_name=receipt-reclaim-${purpose}` });
    },
    start: (app: string) => docker(['start', app]),
    appLogs: (app: string) => spawn('docker', ['logs', '--follow', app], { env, stdio: ['ignore', 'pipe', 'pipe'] }),
    async logs(container: string) {
      try {
        const { stdout, stderr } = await exec('docker', ['logs', container], { env, timeout: 20_000, maxBuffer: 64 * 1024 * 1024 });
        return stdout + stderr;
      } catch {
        throw new Error('Docker logs collection failed');
      }
    },
    async down() {
      try {
        const list = () => docker(['ps', '-aq', '--filter', 'label=' + sqlLabel]);
        for (let attempt = 0; attempt < 5; attempt++) {
          const clients = await list();
          if (!clients) return;
          // The daemon may already be removing a --rm client that just exited.
          await docker(['rm', '-f', ...clients.split('\n')]).catch(() => {});
          await sleep(100);
        }
        if (await list()) throw new Error('Disposable SQL clients did not stop');
      } finally {
        await dc('down', '--volumes', '--remove-orphans');
      }
    },
  };
}
