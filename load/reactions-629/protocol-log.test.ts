import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { command } from '../slice5/stack.ts';
import { containerLogs, maintenanceIntervals } from './maintenance-log.ts';
import { protocolRequestCounts } from './protocol-log.ts';
import { assertStatementLoggingOff, withProtocolLogging } from './protocol-logging.ts';
import { withProtocolMarkers } from './protocol-markers.ts';

// Captured from PostgreSQL 18.7 with the replay log prefix and parameter logging off.
const marker0 = "2026-12-06 02:12:08.035 UTC [123] [postgres@postgres] LOG:  duration: 0.069 ms  statement: SELECT 'replay-protocol-live-test-0';";
const parse = '2026-12-06 02:12:08.068 UTC [130] [log_api@postgres] LOG:  duration: 0.148 ms  parse <unnamed>: SELECT $1::int + 1';
const bind = '2026-12-06 02:12:08.068 UTC [130] [log_api@postgres] LOG:  duration: 0.025 ms  bind <unnamed>: SELECT $1::int + 1';
const execute = '2026-12-06 02:12:08.068 UTC [130] [log_api@postgres] LOG:  duration: 0.003 ms  execute <unnamed>: SELECT $1::int + 1';
const marker1 = "2026-12-06 02:12:08.073 UTC [123] [postgres@postgres] LOG:  duration: 0.041 ms  statement: SELECT 'replay-protocol-live-test-1';";
const prepare = '2026-12-06 02:12:08.106 UTC [136] [log_refill@postgres] LOG:  duration: 0.071 ms  statement: PREPARE refill (int) AS SELECT $1;';
const simple = '2026-12-06 02:12:08.106 UTC [136] [log_refill@postgres] LOG:  duration: 0.047 ms  statement: EXECUTE refill(42);';
const marker2 = "2026-12-06 02:12:08.110 UTC [123] [postgres@postgres] LOG:  duration: 0.039 ms  statement: SELECT 'replay-protocol-live-test-2';";

const marker3 = marker2.replace('live-test-2', 'live-test-3');

const apiCounts = (lines: string[], count = 1) =>
  protocolRequestCounts(lines.join('\n'), 'live-test', count, 'postgres', 'postgres', 'log_api', false);

test('counts real PostgreSQL 18.7 Parse, Bind and Execute records in request order', () => {
  const purger = execute.replace('log_api', 'log_purger');
  const ready = execute.replace('SELECT $1::int + 1', 'SELECT 1');
  assert.deepEqual(apiCounts([marker0, parse, '\tcontinuation', bind, purger, execute, ready, marker1, execute, marker2, bind, execute, marker3], 2),
    [{ parse: 1, bind: 1, execute: 1, simple: 0 }, { parse: 0, bind: 1, execute: 1, simple: 0 }]);
  assert.deepEqual(protocolRequestCounts([marker0, prepare, simple, marker1].join('\n'), 'live-test', 1,
    'postgres', 'postgres', 'log_refill', true), [{ parse: 0, bind: 0, execute: 0, simple: 1 }]);
});

test('rejects missing markers, empty requests and malformed or incomplete protocol evidence', () => {
  for (const lines of [
    [marker0, parse, bind, execute],
    [marker0, parse, bind, execute, marker2],
    [marker0, marker1],
    [marker0, parse, bind, marker1],
    [marker0, parse, bind, execute, execute.replace('execute <unnamed>:', 'unrecognized step:'), marker1],
  ]) assert.equal(apiCounts(lines), null);
});

test('B5 preserves checkpoint and multiline autovacuum records around duration logs', () => {
  const maintenance = [
    '2026-12-06 02:12:08.034 UTC [42] [@] LOG:  checkpoint starting: time',
    '2026-12-06 02:12:08.100 UTC [42] [@] LOG:  checkpoint complete: wrote 32 buffers',
    '2026-12-06 02:12:08.107 UTC [51] [@postgres] LOG:  automatic vacuum of table "fukulow.public.messages": index scans: 0',
    '\tsystem usage: CPU: user: 0.00 s, system: 0.00 s, elapsed: 0.01 s',
  ];
  const expected = maintenanceIntervals(maintenance.join('\n'));
  assert.equal(expected?.length, 2);
  assert.equal(maintenanceIntervals([marker0, parse, bind, execute, marker1].join('\n')), null);
  assert.deepEqual(maintenanceIntervals([
    maintenance[0], marker0, parse, bind, execute, marker1, ...maintenance.slice(1), marker2,
  ].join('\n')), expected);
});

const container = process.env.REACTIONS_629_PROTOCOL_TEST_CONTAINER;
test('captures live PostgreSQL 18.7 protocol records and restores logging after failure', { skip: !container }, async () => {
  const id = randomUUID();
  const role = 'protocol_' + id.replaceAll('-', '');
  const psql = (user: string) => ['exec', '-i', container!, 'psql', '-XqAtw', '-v', 'ON_ERROR_STOP=1',
    '-U', user, '-d', 'postgres'];
  const sql = (query: string) => command('docker', psql('postgres'), query);
  assert.match(sql('SHOW server_version;'), /^18\.7\b/);
  sql(`CREATE ROLE ${role} LOGIN;`);
  try {
    await assert.rejects(withProtocolLogging(sql, async () => {
      assert.throws(() => assertStatementLoggingOff(sql), /duration logging must be off/);
      const since = sql(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');`);
      await withProtocolMarkers(psql('postgres'), id, async mark => {
        await mark(0);
        assert.equal(command('docker', psql(role), 'SELECT $1::int + 1\n\\bind 41\n\\g\n'), '42');
        await mark(1);
        await mark(2);
        assert.equal(command('docker', psql(role),
          'PREPARE refill (int) AS SELECT $1;\nEXECUTE refill(42);\nEXECUTE refill(43);\n'), '42\n43');
        await mark(3);
      });
      const log = await containerLogs(container!, since);
      assert.deepEqual(protocolRequestCounts(log, id, 1, 'postgres', 'postgres', role, false),
        [{ parse: 1, bind: 1, execute: 1, simple: 0 }]);
      assert.deepEqual(protocolRequestCounts(log, id, 2, 'postgres', 'postgres', role, true),
        [{ parse: 1, bind: 1, execute: 1, simple: 0 }, { parse: 0, bind: 0, execute: 0, simple: 2 }]);
      throw new Error('test failure after capture');
    }), /test failure after capture/);
    assertStatementLoggingOff(sql);
  } finally {
    sql(`DROP ROLE ${role};`);
  }
});
