import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { promisify } from 'node:util';
import { containerCpuArgs } from '../harness-core/frequency-container-args.ts';
import { freeBytes } from '../harness-core/host.ts';
import { waitReady } from '../harness-core/postgres.ts';
import { image as postgres } from '../diag-621/w1-fixture/docker.ts';
import { command, docker, sleep } from '../slice5/stack.ts';
import { settings } from './plan.ts';
import type { fixtureInput } from './fixture.ts';
import type { ownership } from './ownership.ts';

const exec = promisify(execFile);
export const dbImage = postgres.replace('postgres@', 'postgres:18.7@');
export const appPort = 8080;
export const template = 'stage_w_template';
const guardBytes = 50_000_000_000;
const termSlot = 'stage_w_relation_wal';
export const k6Image = 'grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276';

export function validateSettings(raw: string) {
  const rows: {name: string; setting: string; source: string}[] = JSON.parse(raw);
  const values = Object.fromEntries(rows.map(({name, setting}) => [name, setting]));
  const required = {
    server_version_num: '180007', data_checksums: 'on', autovacuum: 'on',
    autovacuum_vacuum_insert_threshold: '1000', autovacuum_vacuum_insert_scale_factor: '0.2',
    autovacuum_naptime: '60', autovacuum_vacuum_cost_delay: '2', vacuum_cost_limit: '200',
    max_wal_size: '1024', checkpoint_timeout: '300', wal_compression: 'off',
    log_autovacuum_min_duration: '0', track_io_timing: 'on', track_counts: 'on',
  };
  for (const [name, value] of Object.entries(required)) assert.equal(values[name], value, `wrong PostgreSQL ${name}`);
  const overrides = rows.filter(row => row.source === 'command line').map(row => row.name);
  // The Docker entry point supplies listen_addresses in the pinned image.
  assert.ok(overrides.every(name => ['listen_addresses', ...settings.map(entry => entry.split('=')[0])].includes(name)),
    'extra PostgreSQL command-line settings');
  return rows;
}

export async function createStack(resources: ReturnType<typeof ownership>, fixture: Awaited<ReturnType<typeof fixtureInput>>,
  appImage: string, verify: (id: string, role: 'server' | 'client') => void, requiredBytes: number, signal: AbortSignal, publishApp: boolean) {
  const network = await resources.create('network', ['fukulow-1318-stage-w']);
  const password = randomUUID();
  const appPassword = randomUUID();
  const db = await resources.create('container', ['--pull', 'never', '--network', network, '--network-alias', 'db',
    ...containerCpuArgs('server'), '-e', 'POSTGRES_USER=fukulow', '-e', 'POSTGRES_DB=postgres',
    '-e', `POSTGRES_PASSWORD=${password}`, dbImage, ...settings.flatMap(setting => ['-c', setting])]);
  docker('start', db);
  const sql = (database: string, query: string) => command('docker',
    ['exec', '-i', db, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'fukulow', '-d', database, '-f', '-'], query);
  const admin = (query: string) => sql('postgres', query);
  await waitReady(() => {
    signal.throwIfAborted();
    try { docker('exec', db, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', 'fukulow'); return true; } catch { return false; }
  });
  verify(db, 'server');
  const free = () => freeBytes(docker('exec', db, 'df', '-Pk', '/var/lib/postgresql'));
  assert.ok(free() >= requiredBytes, 'database filesystem lacks restore, clone and WAL headroom');
  const settingsSql = `SELECT json_agg(json_build_object('name',name,'setting',setting,'source',source) ORDER BY name) FROM pg_settings;`;
  const initial = validateSettings(admin(settingsSql));
  admin(`CREATE ROLE fukulow_app LOGIN PASSWORD '${appPassword}' NOSUPERUSER NOINHERIT NOBYPASSRLS;
    CREATE DATABASE ${template};`);
  const fd = openSync(fixture.dump, 'r');
  try {
    const child = spawn('docker',
      ['exec', '-i', db, 'pg_restore', '--exit-on-error', '-U', 'fukulow', '-d', template],
      {signal, stdio: [fd, 'ignore', 'inherit']});
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error('W1 pg_restore failed')));
    });
  } finally { closeSync(fd); }
  const bytes = Number(admin(`SELECT pg_database_size('${template}');`));
  assert.ok(Number.isSafeInteger(bytes) && bytes > 0, 'unreadable W1 database size');
  admin(`ALTER DATABASE ${template} ALLOW_CONNECTIONS false;`);
  return {
    db, network, sql, admin, bytes,
    checkSettings(database: string) {
      assert.deepEqual(validateSettings(sql(database, settingsSql)), initial, 'pg_settings changed between arms');
    },
    checkDisk(walBudget = 0) {
      assert.ok(free() >= guardBytes + walBudget, 'database filesystem below remaining WAL budget and reserve');
    },
    clone(database: string, walBudget: number, reserve = guardBytes) {
      assert.match(database, /^stage_w_[a-f0-9]{32}$/);
      assert.ok(free() >= 1.5 * bytes + reserve + walBudget, 'insufficient FILE_COPY and WAL space');
      admin(`CREATE DATABASE ${database} TEMPLATE ${template} STRATEGY FILE_COPY;`);
    },
    drop(database: string) {
      assert.match(database, /^stage_w_[a-f0-9]{32}$/);
      admin(`DROP DATABASE ${database} WITH (FORCE);`);
    },
    log() {
      const {stderr, stdout, status} = spawnSync('docker', ['logs', db], {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
      assert.equal(status, 0, 'PostgreSQL log unreadable');
      return stdout + '\n' + stderr;
    },
    retainWal() { admin(`SELECT pg_create_physical_replication_slot('${termSlot}', true);`); },
    releaseWal() { admin(`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name='${termSlot}';`); },
    async startApp(database: string) {
      const app = await resources.create('container', ['--pull', 'never', '--network', network, '--network-alias', 'app',
        ...containerCpuArgs('server'), '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
        ...(publishApp ? ['-p', '127.0.0.1::8080'] : []), '-e', `DATABASE_URL=postgres://fukulow_app:${appPassword}@db:5432/${database}`,
        '-e', 'FUKULOW_ADDR=0.0.0.0:8080', '-e', `FUKULOW_SETUP_TOKEN=${randomUUID()}`,
        '-e', 'FUKULOW_SEND_BURST=1000000', '-e', 'FUKULOW_SEND_REFILL_PER_SECOND=1000000', appImage]);
      docker('start', app);
      verify(app, 'server');
      for (let i = 0; i < 90; i++) {
        signal.throwIfAborted();
        try {
          await exec('docker', ['exec', app, 'fukulow-server', 'probe'], {timeout: 2000, signal});
          return app;
        } catch {
          assert.equal(docker('inspect', '--format', '{{.State.Running}}', app), 'true', 'app exited during startup (check migration history and image pin)');
          await sleep(1000);
        }
      }
      throw new Error('app startup readiness timeout');
    },
  };
}
