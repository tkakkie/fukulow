import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { containerCpuArgs } from '../harness-core/frequency-container-args.ts';
import { freeBytes } from '../harness-core/host.ts';
import { waitReady } from '../harness-core/postgres.ts';
import { image as postgres } from '../diag-621/w1-fixture/docker.ts';
import { command, docker, sleep } from '../slice5/stack.ts';
import { settings } from './plan.ts';
import { snapshotLaunch } from '../search-engines/d3r/snapshot.ts';
import { guardBytes } from './disk.ts';
import type { ownership } from './ownership.ts';

const exec = promisify(execFile);
export const dbImage = postgres.replace('postgres@', 'postgres:18.7@');
export const appPort = 8080;
export const template = 'stage_w_template';
const termSlot = 'stage_w_relation_wal';
export const k6Image = 'grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276';
export const settingsSql = `SELECT json_agg(json_build_object('name',name,'setting',setting,'source',source) ORDER BY name) FROM pg_settings;`;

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

export function assertRestoredCluster(admin: (query: string) => string) {
  assert.equal(admin(`SELECT NOT pg_is_in_recovery()
    AND NOT EXISTS (SELECT FROM pg_replication_slots)
    AND NOT EXISTS (SELECT FROM pg_db_role_setting)
    AND NOT EXISTS (SELECT FROM pg_file_settings WHERE sourcefile LIKE '%/postgresql.auto.conf');`), 't',
  'restored cluster has recovery, slots or stale settings');
}

export function waitForDatabase(db: string, restoring: boolean, signal: AbortSignal, run = docker) {
  return waitReady(() => {
    signal.throwIfAborted();
    try {
      run('exec', db, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', 'fukulow');
      return true;
    } catch {
      const state = run('inspect', '--format', '{{.State.Running}} (exit {{.State.ExitCode}})', db);
      assert.ok(state.startsWith('true '), `PostgreSQL container ${db} exited during startup: ${state}`);
      return false;
    }
  }, restoring ? {tries: 3601} : undefined); // Allow 30 minutes for archive extraction and startup.
}

export async function createStack(resources: ReturnType<typeof ownership>, snapshot: string | undefined,
  appImage: string, verify: (id: string, role: 'server' | 'client') => void, remainingBytes: number, signal: AbortSignal, publishApp: boolean, serverArgs = containerCpuArgs('server')) {
  const network = await resources.create('network', ['fukulow-1318-stage-w-' + resources.owner]);
  const password = randomUUID();
  const appPassword = randomUUID();
  const launch = snapshot ? snapshotLaunch(snapshot) : {options: [], args: []};
  const databaseSettings = snapshot ? settings : [...settings, 'autovacuum=off', 'max_wal_size=16GB', 'checkpoint_timeout=1h'];
  const db = await resources.create('container', ['--name', 'stage-w-db-' + resources.owner, '--pull', 'never', '--network', network, '--network-alias', 'db',
    ...serverArgs, ...(snapshot ? [] : ['--shm-size', '1g']), '-e', 'POSTGRES_USER=fukulow', '-e', 'POSTGRES_DB=postgres',
    '-e', `POSTGRES_PASSWORD=${password}`, ...launch.options, dbImage, ...launch.args, ...databaseSettings.flatMap(setting => ['-c', setting])]);
  docker('start', db);
  const psql = (database: string) => ['exec', '-i', db, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'fukulow', '-d', database];
  const sql = (database: string, query: string) => command('docker', [...psql(database), '-f', '-'], query);
  const admin = (query: string) => sql('postgres', query);
  await waitForDatabase(db, Boolean(snapshot), signal);
  verify(db, 'server');
  const diskArgs = ['exec', db, 'df', '-Pk', '/var/lib/postgresql'];
  const free = () => freeBytes(docker(...diskArgs));
  assert.ok(free() >= remainingBytes, 'database filesystem lacks remaining restore, clone and WAL headroom');
  const initial = snapshot ? validateSettings(admin(settingsSql)) : undefined;
  if (snapshot) {
    assertRestoredCluster(admin);
    admin(`ALTER ROLE fukulow_app PASSWORD '${appPassword}';`);
  } else {
    admin(`CREATE ROLE fukulow_app LOGIN PASSWORD '${appPassword}' NOSUPERUSER NOINHERIT NOBYPASSRLS;
      CREATE DATABASE ${template};`);
  }
  const templateBytes = () => {
    const bytes = Number(admin(`SELECT pg_database_size('${template}');`));
    assert.ok(Number.isSafeInteger(bytes) && bytes > 0, 'unreadable W1 database size');
    return bytes;
  };
  return {
    db, network, sql, admin, get bytes() { return templateBytes(); },
    async read(database: string, query: string, signal: AbortSignal, timeout = 4000) {
      return (await exec('docker', [...psql(database), '-c', query], {signal, timeout})).stdout.trim();
    },
    async diskFree(signal: AbortSignal) {
      return freeBytes((await exec('docker', diskArgs, {signal, timeout: 3000})).stdout);
    },
    async migrate() {
      assert.ok(!snapshot, 'migration requires the preparation stack');
      resources.assertOwned('container', db);
      const migration = await resources.create('container', ['--pull', 'never', '--network', network,
        ...serverArgs, '-e', `DATABASE_URL=postgres://fukulow:${password}@db:5432/${template}`,
        appImage, 'migrate']);
      try { await exec('docker', ['start', '-a', migration], {signal, timeout: 120_000}); }
      finally { resources.removeContainer(migration); }
    },
    checkSettings(database: string) {
      if (!initial) return;
      assert.deepEqual(validateSettings(sql(database, settingsSql)), initial, 'pg_settings changed between arms');
    },
    checkDisk(walBudget = 0) {
      assert.ok(free() >= guardBytes + walBudget, 'database filesystem below remaining WAL budget and reserve');
    },
    clone(database: string, walBudget: number, reserve = guardBytes) {
      assert.match(database, /^stage_w_[a-f0-9]{32}$/);
      resources.assertOwned('container', db);
      assert.ok(free() >= 1.5 * templateBytes() + reserve + walBudget, 'insufficient FILE_COPY and WAL space');
      admin(`CREATE DATABASE ${database} TEMPLATE ${template} STRATEGY FILE_COPY;`);
    },
    drop(database: string) {
      assert.match(database, /^stage_w_[a-f0-9]{32}$/);
      resources.assertOwned('container', db);
      admin(`DROP DATABASE ${database} WITH (FORCE);`);
    },
    log() {
      const {stderr, stdout, status} = spawnSync('docker', ['logs', db], {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
      assert.equal(status, 0, 'PostgreSQL log unreadable');
      return stdout + '\n' + stderr;
    },
    retainWal() {
      resources.assertOwned('container', db);
      admin(`SELECT pg_create_physical_replication_slot('${termSlot}', true);`);
    },
    releaseWal() {
      resources.assertOwned('container', db);
      admin(`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name='${termSlot}';`);
    },
    removeApp: resources.removeContainer,
    async startApp(database: string) {
      const app = await resources.create('container', ['--pull', 'never', '--network', network, '--network-alias', 'app',
        ...serverArgs, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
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
