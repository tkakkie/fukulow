import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { callerLock, checkIdle, hostPlacement } from '../d3r-leak/host.ts';
import { boundedCommand, command, docker } from '../bench.ts';
import { noOtherClients, ownerSql, type Fixture, type OwnerConnection } from './fixture.ts';

// The installed copy of drop-caches.sh (README). No arguments: sudo-rs matches sudoers arguments word by
// word, so the former `sh -ec 'sync; echo 3 > …'` call never matched its NOPASSWD entry (#1394).
export const dropCachesPath = '/usr/local/sbin/fukulow-drop-caches';
export const dropCachesArgv = ['-n', dropCachesPath];

export type HostCheck = {lock: boolean; idle: boolean; performance: boolean; governors: string[]; errors: string[]};
export function hostCheck(fixture?: OwnerConnection, session?: string): HostCheck {
  const errors: string[] = [];
  let lock = false;
  let idle = false;
  let performance = false;
  let governors: string[] = [];
  try {
    const held = callerLock();
    lock = session === undefined || held.session === session;
  } catch (error) { errors.push(String(error)); }
  try {
    hostPlacement();
    checkIdle(fixture ? [fixture.container] : [], [process.ppid]);
    const processes = command('ps', ['-Ao', 'comm=']).split('\n').map(row => row.trim());
    assert.ok(!processes.some(name => /^(codex|neon|neon-worker|claude)$/i.test(name)), 'Codex, Claude or Neon worker active');
    if (fixture) assert.ok(noOtherClients(fixture), 'Other PostgreSQL clients are active');
    idle = true;
  } catch (error) { errors.push(String(error)); }
  try {
    const frequency = '/sys/devices/system/cpu/cpufreq';
    governors = readdirSync(frequency).filter(name => /^policy\d+$/.test(name))
      .map(name => readFileSync(`${frequency}/${name}/scaling_governor`, 'utf8').trim());
    performance = governors.length > 0 && governors.every(governor => governor === 'performance');
  } catch (error) { errors.push(String(error)); }
  return {lock, idle, performance, governors, errors};
}

export function localDocker() {
  const endpoint = process.env.DOCKER_HOST || docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}');
  assert.match(endpoint, /^unix:\/\/\//, 'The PostgreSQL container must be on the Ubuntu host dropping its caches');
}

export function restartCold(container: string, ownerQuery: (text: string) => string, trackIo: boolean) {
  const startTime = () => ownerQuery('SELECT pg_postmaster_start_time();');
  const before = startTime();
  docker('restart', container);
  boundedCommand('docker', ['exec', container, 'sh', '-ec',
    'until pg_isready -q -h 127.0.0.1; do sleep 1; done'], 30_000);
  const postmaster = startTime();
  assert.notEqual(postmaster, before, 'Postmaster did not restart');
  assert.equal(ownerQuery('SHOW track_io_timing;'), trackIo ? 'on' : 'off');
  return { restarted: true, dropped: false, postmaster };
}

export function dropHostCaches() {
  execFileSync('sudo', dropCachesArgv, {stdio: 'pipe', timeout: 60_000});
}

export function cacheController(fixture: Fixture, session: string, searchAccess?: () => string) {
  const previousSetting = ownerSql(fixture, `SELECT setting FROM pg_file_settings
    WHERE name='track_io_timing' AND sourcefile LIKE '%/postgresql.auto.conf' ORDER BY seqno DESC LIMIT 1;`);
  let override = false;
  let enabled = false;
  return {
    async cold(trackIo: boolean, record: (proof: ColdProof) => void) {
      const proof: ColdProof = {restarted: false, dropped: false};
      try {
        assert.equal(callerLock().session, session, 'HOST-BUSY changed');
        if (enabled !== trackIo) {
          ownerSql(fixture, `ALTER SYSTEM SET track_io_timing = '${trackIo ? 'on' : 'off'}';`);
          enabled = trackIo;
          override = true;
        }
        const before = searchAccess?.();
        Object.assign(proof, restartCold(fixture.container, text => ownerSql(fixture, text), trackIo));
        dropHostCaches();
        proof.dropped = true;
        if (searchAccess) proof.untouched = searchAccess() === before && noOtherClients(fixture);
      } finally {
        record(proof);
      }
    },
    restore() {
      if (!override) return;
      assert.ok(previousSetting === '' || /^(on|off|true|false|0|1)$/i.test(previousSetting));
      ownerSql(fixture, previousSetting ? `ALTER SYSTEM SET track_io_timing = '${previousSetting}';`
        : 'ALTER SYSTEM RESET track_io_timing;');
      ownerSql(fixture, 'SELECT pg_reload_conf();');
    },
  };
}

export type ColdProof = {restarted: boolean; dropped: boolean; postmaster?: string; untouched?: boolean};

export function cloneCapacity(fixture: Fixture, databaseBytes: number) {
  const lines = docker('exec', fixture.container, 'sh', '-ec', 'df -Pk "$PGDATA"').split('\n');
  const freeBytes = Number(lines.at(-1)?.trim().split(/\s+/)[3]) * 1024;
  assert.ok(Number.isSafeInteger(freeBytes) && freeBytes >= 0, 'Unable to read free bytes on PGDATA filesystem');
  const requiredBytes = 1.5 * databaseBytes + 50_000_000_000;
  return {freeBytes, requiredBytes, sufficient: freeBytes >= requiredBytes};
}
