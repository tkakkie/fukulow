import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { docker } from '../slice5/stack.ts';
import { settings } from './plan.ts';
import { dbImage, settingsSql, validateSettings, waitForDatabase } from './stack.ts';
import { checkpointLog, openingCheckpointSql } from './wal-check-log.ts';
import { observationSql, parseObservation, readWalDirectoryBytes } from './wal-check-observe.ts';
import { order } from './wal-check-report.ts';
import { walSettings } from './wal-check-settings.ts';
import { clearCellWal } from './wal-check.ts';

test('between-cell WAL cleanup reloads 1 GB before the checkpoint and preserves the redo check', async () => {
  const calls: string[] = [];
  const lsn = '0/2000000';
  const admin = (query: string) => {
    calls.push(query);
    return query.includes('pg_current_wal_insert_lsn') ? lsn : 't';
  };
  await clearCellWal(admin, async gb => { calls.push(`apply ${gb} GB`); return []; }, new AbortController().signal);
  assert.deepEqual(calls, ['apply 1 GB', 'SELECT pg_current_wal_insert_lsn();', 'CHECKPOINT;',
    `SELECT redo_lsn >= '${lsn}'::pg_lsn FROM pg_control_checkpoint();`]);
});

test('local PostgreSQL 18.7 reloads and verifies A, B, B, A with unchanged settings outside max_wal_size',
  {skip: process.env.WAL_CHECK_LOCAL_PG !== '1', timeout: 30_000}, async t => {
    const image = dbImage.replace(':18.7@', '@');
    const db = docker('create', '--name', 'wal-check-test-' + randomUUID(), '--pull', 'never', '--network', 'none',
      '-e', 'POSTGRES_USER=fukulow', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', image,
      ...settings.flatMap(entry => ['-c', entry]));
    t.after(() => docker('rm', '-fv', db));
    docker('start', db);
    const signal = AbortSignal.timeout(20_000);
    await waitForDatabase(db, false, signal);
    const sql = (query: string) => docker('exec', db, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'fukulow', '-d', 'postgres', '-c', query);
    const config = walSettings(sql);
    const windows = [];
    for (const [i, gb] of order.entries()) {
      await config.apply(gb, signal);
      assert.equal(sql('SHOW max_wal_size'), gb + 'GB');
      assert.equal(config.check(sql, gb).find(row => row.name === 'max_wal_size')?.setting, String(1024 * gb));
      const marker = randomUUID().replaceAll('-', '');
      sql(openingCheckpointSql(marker));
      sql('CHECKPOINT;');
      const start = Date.now();
      windows.push({marker, start});
      assert.ok(await readWalDirectoryBytes(async query => sql(query)) > 0);
      if (gb === 16) assert.throws(() => validateSettings(sql(settingsSql)), /wrong PostgreSQL max_wal_size/);
      if (i + 1 < order.length) await clearCellWal(query => {
        if (query === 'CHECKPOINT;') assert.equal(sql('SHOW max_wal_size'), '1GB');
        return sql(query);
      }, config.apply, signal);
    }
    assert.throws(() => config.check(sql, 16), /wrong effective max_wal_size/);
    const activity = sql(`CREATE TABLE messages (organization_id integer NOT NULL);
      CREATE TABLE message_search_terms (organization_id integer NOT NULL);
      SELECT pg_stat_reset_shared('wal'); SELECT pg_stat_reset_shared('checkpointer');`);
    assert.equal(activity, '');
    const observed = parseObservation(sql(observationSql), '8:0 rbytes=0 wbytes=0', Date.now());
    assert.ok(observed.waits.some(row => row.backend_type === 'checkpointer'));
    const log = spawnSync('docker', ['logs', db], {encoding: 'utf8'});
    assert.equal(log.status, 0);
    for (const {marker, start} of windows) {
      assert.equal(checkpointLog(log.stdout + log.stderr, marker, start, start, start).runningAtEnd, null);
    }
    sql("ALTER SYSTEM SET checkpoint_timeout = '10min';");
    assert.equal(sql('SELECT pg_reload_conf();'), 't');
    await assert.rejects(config.apply(16, signal), /pg_settings changed outside max_wal_size/);
  });
