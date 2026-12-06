import assert from 'node:assert/strict';
import test from 'node:test';
import { validateRestoredRows } from './wal/wal-rebuild.ts';
import { configureRebuild, rebuildDiskFailure, rebuildPostgresArguments, rebuildSettingsFailure,
  requiredMaxWalBytes } from './wal/wal-rebuild-setup.ts';
import { rebuildCheckpointFailure, rebuildCheckpointReasons, rebuildIoDeltas, rebuildLogWindow,
  rebuildTempLog, rebuildValidity, rebuildWorkerLog } from './wal/wal-rebuild-stats.ts';

const start = 'LOG:  rebuild-marker start', end = 'LOG:  rebuild-marker end';
const logs = (...lines: string[]) => lines.join('\n');

test('rebuild rejects checkpoints that start or finish in the build and reports starting flags', () => {
  const counters = { timed: 0, requested: 1, done: 1 };
  const prep = 'LOG:  checkpoint complete: explicit checkpoint';
  const wal = '2026-12-06 [13] LOG:  checkpoint starting: wal';
  const time = '2026-12-06 [13] LOG:  checkpoint starting: time';
  const failure = (raw: string, after = counters) => rebuildCheckpointFailure(counters, after, raw, 'rebuild-marker');
  assert.equal(failure(logs(prep, start, end, wal)), undefined);
  assert.match(failure(logs(prep, start, wal, time, end)) ?? '', /INVALID checkpoint activity.*wal, time/);
  assert.match(failure(logs(wal, start, prep, end)) ?? '', /INVALID checkpoint activity.*unavailable/);
  assert.match(failure(logs(start, end), { ...counters, timed: 1 }) ?? '', /INVALID checkpoint activity/);
  assert.match(failure(logs(start, wal)) ?? '', /INVALID missing.*boundaries/);
  assert.deepEqual(rebuildCheckpointReasons(rebuildLogWindow(logs(time, start, wal, end), 'rebuild-marker')!), ['wal']);
});

test('only temporary files logged between markers contribute to the sum', () => {
  const temp = (size: number) => `[21] LOG:  temporary file: path "base/pgsql_tmp/pgsql_tmp21.0", size ${size}`;
  const lines = rebuildLogWindow(logs(temp(99), start, temp(1024), 'STATEMENT:  CREATE INDEX', temp(23), end, temp(500)),
    'rebuild-marker');
  assert.deepEqual(rebuildTempLog(lines!), { files: 2, bytes: 1047 });
  assert.deepEqual(rebuildTempLog([]), { files: 0, bytes: 0 });
});

test('parallel counts come from a matching build log when available', () => {
  const log = 'DEBUG:  building index "message_search_terms_maintenance" on table "message_search_terms"';
  assert.deepEqual(rebuildWorkerLog([`${log} with request for 2 parallel workers`]), { planned: 2, launched: undefined });
  assert.deepEqual(rebuildWorkerLog([`${log} serially`]), { planned: 0, launched: 0 });
  assert.deepEqual(rebuildWorkerLog([]), { planned: undefined, launched: undefined });
});

test('rebuild validity requires stable autovacuum and autoanalyze counts', () => {
  const before = { autovacuum_count: 0, autoanalyze_count: 0 };
  assert.equal(rebuildValidity(before, before).validity, 'VALID');
  for (const name of ['autovacuum_count', 'autoanalyze_count'] as const) {
    const result = rebuildValidity(before, { ...before, [name]: 1 });
    assert.equal(result.validity, 'INVALID');
    assert.match(result.failure ?? '', new RegExp(`${name} changed from 0 to 1`));
    assert.equal(result.checks.find(check => check.name === name)?.passed, false);
  }
});

test('I/O deltas keep counts separate by backend type and preserve unsupported counters', () => {
  const base = { reads: 4, writes: 2, extends: 0, read_bytes: 32_768, write_bytes: 16_384, extend_bytes: null };
  const delta = rebuildIoDeltas({ 'client backend': base, 'parallel worker': base }, {
    'client backend': { ...base, reads: 5, read_bytes: 40_960 },
    'parallel worker': { ...base, writes: 5, write_bytes: 40_960 },
  });
  assert.deepEqual(delta, {
    'client backend': { reads: 1, writes: 0, extends: 0, read_bytes: 8192, write_bytes: 0, extend_bytes: null },
    'parallel worker': { reads: 0, writes: 3, extends: 0, read_bytes: 0, write_bytes: 24_576, extend_bytes: null },
  });
});

const MiB = 1024 ** 2, GiB = 1024 ** 3;
test('required max_wal_size has an 8 GiB floor and rounds up to whole MB', () => {
  assert.equal(requiredMaxWalBytes(GiB, 0.9), 8 * GiB);
  assert.equal(requiredMaxWalBytes(4 * GiB, 0.5), 12 * GiB);
  assert.equal(requiredMaxWalBytes(4 * GiB + 1, 0.5), 12 * GiB + MiB);
  assert.equal(requiredMaxWalBytes(3 * GiB, 0.9), 11_674 * MiB);
});

test('the rebuild aborts setup for insufficient WAL, wrong timeouts or unreadable or insufficient disk', () => {
  const ceiling = { restoredIndexBytes: 2 * GiB, requiredMaxWalBytes: 8 * GiB, effectiveMaxWalBytes: 8 * GiB,
    checkpointTimeoutSeconds: 3600 };
  const settings = { log_checkpoints: 'on', logging_collector: 'off', log_temp_files: '0', autovacuum: 'off' };
  assert.equal(rebuildSettingsFailure(ceiling, settings), undefined);
  assert.match(rebuildSettingsFailure({ ...ceiling, effectiveMaxWalBytes: 7 * GiB }, settings) ?? '', /Setup failure: effective max_wal_size.*requires/);
  assert.match(rebuildSettingsFailure({ ...ceiling, checkpointTimeoutSeconds: 300 }, settings) ?? '', /Setup failure: effective checkpoint_timeout/);
  assert.match(rebuildSettingsFailure(ceiling, { ...settings, log_temp_files: '-1' }) ?? '', /Setup failure: unexpected.*logging/);
  assert.equal(rebuildDiskFailure(12 * GiB, 12 * GiB), undefined);
  assert.match(rebuildDiskFailure(12 * GiB - 1, 12 * GiB) ?? '', /Setup failure: PGDATA.*requires/);
  assert.match(rebuildDiskFailure(NaN, 12 * GiB) ?? '', /Setup failure: cannot read free bytes/);
});

test('only the disposable rebuild changes checkpoint settings and leaves both maintenance settings at defaults', () => {
  assert.ok(rebuildPostgresArguments.includes('checkpoint_timeout=1h'));
  assert.ok(rebuildPostgresArguments.includes('log_temp_files=0'));
  assert.ok(!rebuildPostgresArguments.some(arg => /^(max_wal_size|maintenance_work_mem|max_parallel_maintenance_workers)=/.test(arg)));
  assert.equal(rebuildPostgresArguments.filter(arg => arg === 'postgres' || arg === '-c').length,
    (rebuildPostgresArguments.length + 1) / 2);
});

test('a missing index size or failed reload stops WAL configuration', async () => {
  await assert.rejects(configureRebuild(() => assert.fail('Bad index size must fail before SQL'), 0), /invalid restored.*size/);
  const statements: string[] = [];
  const owner = (sql: string) => {
    statements.push(sql);
    if (sql.startsWith('SHOW')) return '0.9';
    if (sql.includes('pg_reload_conf')) return 'f';
    return '';
  };
  await assert.rejects(configureRebuild(owner, GiB), /could not reload/);
  assert.deepEqual(statements, ['SHOW checkpoint_completion_target;', "ALTER SYSTEM SET max_wal_size = '8192MB';", 'SELECT pg_reload_conf();']);
});

test('rebuild checks the actual table counts against W1 metadata', () => {
  const rows = { messages: 580_091, messageSearchTerms: 159_755_534 };
  assert.doesNotThrow(() => validateRestoredRows(rows, rows));
  assert.throws(() => validateRestoredRows({ ...rows, messages: 0 }), /INVALID restored fixture row counts/);
  assert.throws(() => validateRestoredRows(rows, { ...rows, messageSearchTerms: 1 }), /INVALID.*differ from fixture-meta.json/);
});
