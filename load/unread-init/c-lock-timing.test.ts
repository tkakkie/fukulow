import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { allTableStats } from './c-accounting.ts';
import { noControl } from './c-control.ts';
import { cMatrix } from './c-fixture.ts';
import { backlogSql, collectGc } from './c-gc.ts';
import { cProbeTransactions } from './c-limits.ts';
import { lockReviewSql } from './c-lock-review.ts';
import { plannerDefaultsSql } from './c-plan-review.ts';
import { Database, type Session } from './database.ts';
import { measureAccess } from './measure-access.ts';
import { multiSender, multiWriter, probeChannelsSql } from './multi-channel-sql.ts';
import { measureMultiChannel } from './multi-channel.ts';
import { stats } from './sql.ts';

const point = cMatrix(false).find(p => p.operation === 'public')!;
const bounds = { tx: cProbeTransactions(point), control: noControl, rendezvous: 10_000 };
const sample = JSON.stringify({ at: 1, activity: [], locks: [] });
const runtimeRole = JSON.stringify({ user: 'fukulow_app', bypass: false, super: false, owns: 0, trackFunctions: 'none' });
const io = JSON.stringify({ hit: 0, read: 0, tempFiles: 0, tempBytes: 0 });
const latency = '{"latency_ms":1}';
const session = (query: (sql: string) => string | Promise<string>) => ({
  async query(sql: string) { return query(sql); },
  async close() {},
}) as Session;
const pendingSender = () => {
  let committed!: () => void;
  const output = new Promise<string>(resolve => { committed = () => resolve(latency); });
  return { output, committed };
};

test('single-Channel mutation and COMMIT are submitted while a lock sample is still pending', async () => {
  const sender = pendingSender();
  let committed = false;
  const writer = session(sql => {
    if (sql.startsWith('SET application_name')) return '';
    if (sql.includes('FROM pg_roles')) return runtimeRole;
    if (sql.includes('count(*) FROM channels')) return '0';
    if (sql.includes('pg_backend_pid')) return '1';
    if (sql.includes('AS before_lock')) return '[100,101]';
    assert.match(sql, /EXPLAIN [\s\S]*COMMIT;/);
    committed = true;
    sender.committed();
    return `[]\n${latency}\n{"commit":[102,103]}`;
  });
  let wal = 0;
  const observer = session(async sql => {
    if (sql === lockReviewSql) {
      await nextTurn();
      assert.ok(committed, 'access writer waited for the observer');
      return sample;
    }
    if (sql.includes("wait_event='advisory'")) return 't';
    if (sql.startsWith('SET application_name') || sql.includes('pg_stat_clear_snapshot')) return '';
    if (sql === stats) return '{}';
    if (sql.includes('pg_stat_get_backend_wal')) return JSON.stringify({ wal_bytes: wal, wal_fpi: 0, wal_records: wal++ });
    if (sql.includes('pg_stat_database')) return io;
    if (sql.includes('pg_current_wal_lsn')) return '0';
    assert.fail(`unexpected access observer SQL: ${sql}`);
  });
  const send = session(sql => sql.includes('FROM pg_roles') ? runtimeRole : sql.startsWith('SET application_name') ? '' : sender.output);
  const db = { open: (_name: string, role?: string) => role === 'postgres' ? observer : send } as Database;
  const result = await measureAccess(db, 'access', writer, point, true, 'none', stats, bounds);
  assert.equal(result.observedWait, true);
  assert.deepEqual(result.holdMs, { lower: 1, upper: 3 });
  assert.deepEqual(result.reviewSamples, [JSON.parse(sample)]);
});

test('ten-Channel COMMIT is submitted while post-rendezvous sampling is still pending', async () => {
  const targets = Array.from({ length: 10 }, (_, i) => ({ id: String(i), fixtureIndex: i + 1 }));
  const acquired = [{ fixtureIndex: 1, application: multiWriter, granted: true }];
  const senders = targets.map(({ fixtureIndex }) => ({ fixtureIndex, application: multiSender(fixtureIndex), granted: fixtureIndex !== 1 }));
  const sender = pendingSender();
  let commitSubmitted = false;
  const writer = session(sql => {
    if (sql === plannerDefaultsSql) return '[]';
    if (sql.startsWith('SET application_name')) return '';
    if (sql.includes('FROM pg_roles')) return runtimeRole;
    if (sql === 'COMMIT;') {
      commitSubmitted = true;
      sender.committed();
      return '';
    }
    assert.match(sql, /EXPLAIN .*UPDATE channels/);
    return `[]\n${JSON.stringify(acquired)}`;
  });
  let rendezvousPolls = 0;
  const observer = session(async sql => {
    if (sql === lockReviewSql) {
      await nextTurn();
      assert.ok(commitSubmitted, 'ten-Channel writer waited for the observer');
      return sample;
    }
    assert.ok(sql.endsWith(lockReviewSql));
    const locks = ++rendezvousPolls === 1 ? acquired : [...acquired, ...senders];
    return `${JSON.stringify(locks)}\n${sample}`;
  });
  const baseline = session(sql => sql.includes('FROM pg_roles') ? runtimeRole : sql.includes('latency_ms') ? latency : '');
  const send = session(sql => sql.includes('FROM pg_roles') ? runtimeRole
    : sql.startsWith('SET application_name') ? '' : sender.output);
  let appSessions = 0;
  const db = Object.assign(new Database(), {
    clone() {}, drop() {},
    sql: (sql: string) => sql === probeChannelsSql ? JSON.stringify(targets) : '',
    open: (name: string, role?: string) => name === 'multi_baseline' ? baseline
      : role === 'postgres' ? observer : appSessions++ === 0 ? writer : send,
  });
  const result = await measureMultiChannel(db, 'seed', point, 'none', undefined, bounds);
  assert.equal(result.samples[0].observedWait, true);
  assert.deepEqual(result.acquired, acquired);
  assert.ok(result.reviewSamples && result.reviewSamples.length > rendezvousPolls);
});

test('GC work and terminal cursor each submit COMMIT with their mutation while sampling is pending', async () => {
  const transactions: string[] = [];
  const writer = session(sql => {
    if (sql.includes(backlogSql)) return '{"headers":0,"retired":0,"totals":0,"own":0,"maxRetiredAgeMs":0}';
    if (sql.includes('pg_backend_pid')) return '1';
    if (sql.includes('pg_try_advisory_xact_lock')) return 't';
    if (sql.includes('pg_stat_force_next_flush')) return '';
    assert.match(sql, /unread_snapshot_gc[\s\S]*COMMIT;/);
    transactions.push(sql);
    return sql.includes('before_cursor') ? '[]\n{"upper":1}' : '[]\n{"before":99,"after":100,"commit":101,"committed":102}';
  });
  const observer = session(async sql => {
    if (sql === lockReviewSql) {
      await nextTurn();
      assert.equal(transactions.length, 2, 'GC writer waited for the observer');
      return sample;
    }
    if (sql.includes('pg_stat_clear_snapshot')) return '';
    if (sql === allTableStats) return '{}';
    if (sql.includes('pg_stat_get_backend_wal')) return '{"bytes":0,"records":0,"fpi":0}';
    if (sql.includes('pg_stat_database')) return io;
    if (sql.includes('pg_current_wal_insert_lsn') || sql.includes('pg_wal_lsn_diff')) return '0';
    assert.fail(`unexpected GC observer SQL: ${sql}`);
  });
  const competitor = session(() => '{"start":100,"end":101}');
  const result = await collectGc(writer, observer, competitor, competitor, competitor, 10, 0, false, reason => assert.fail(reason));
  const first = result.steps[0].result;
  assert.ok('probes' in first && first.probes?.concurrent);
  assert.equal(first.cursorHoldMs, 1);
  assert.deepEqual(result.lockSamples, [JSON.parse(sample)]);
});
