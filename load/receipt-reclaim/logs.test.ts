import assert from 'node:assert/strict';
import { test } from 'node:test';
import { events, purgeDurations, purgeEvent, timestampUs } from './logs.ts';

const timestamp = '2026-11-29T11:11:13.123456789Z';
const atUs = 1795950673123456;
const log = (target: string, level: string, event: string, operation?: string) =>
  JSON.stringify({ timestamp, target, level, fields: { event, operation } });
const measurement = 'fukulow_receipt_purge_measurement';

test('purgeEvent returns non-JSON and non-object JSON lines verbatim', () => {
  for (const line of ['  Docker CLI warning  ', '', 'null', '[{}]', '"message"', '42', 'true']) {
    assert.equal(purgeEvent(line), line);
  }
  assert.equal(purgeEvent('{}'), null);
});

test('events separates diagnostics from recognized events in CRLF logs', () => {
  const diagnostics: string[] = [];
  assert.deepEqual(events('', diagnostics), []);
  assert.deepEqual(diagnostics, []);

  const ready = log('fukulow', 'INFO', 'server_listening');
  const sweep = log(measurement, 'TRACE', 'receipt_discovery_sweep');
  const lines = [ready, '  Docker CLI warning  ', '', '{}', sweep, 'null', ''];
  assert.deepEqual(events(lines.join('\r\n'), diagnostics), [
    { kind: 'ready', atUs },
    { kind: 'boundary', atUs },
  ]);
  assert.deepEqual(diagnostics, ['  Docker CLI warning  ', '', 'null']);
});

test('receipt sweeps use the gated TRACE target and preserve server microseconds', () => {
  assert.equal(timestampUs(timestamp), atUs);
  assert.deepEqual(purgeEvent(log(measurement, 'TRACE', 'receipt_discovery_sweep')), { kind: 'boundary', atUs });
  assert.equal(purgeEvent(log(measurement, 'DEBUG', 'receipt_discovery_sweep')), null);
  assert.equal(purgeEvent(log('fukulow', 'TRACE', 'receipt_discovery_sweep')), null);
});

test('two database failures invalidate sweeps and batch timeouts only count as overruns', () => {
  for (const operation of ['operation_receipts_discovery', 'operation_receipts_expiry'])
    assert.deepEqual(purgeEvent(log('fukulow', 'WARN', 'database_failure', operation)), { kind: 'warning', atUs, operation });
  assert.equal(purgeEvent(log('fukulow', 'WARN', 'database_failure', 'different_query')), null);
  assert.deepEqual(purgeEvent(log('fukulow', 'WARN', 'receipt_purge_batch_timeout')), { kind: 'overrun', atUs });
});

test('purge latency uses only completed DELETE executions in the cell window', () => {
  const sql = 'WITH expired AS MATERIALIZED (SELECT actor FROM operation_receipts) DELETE FROM operation_receipts r USING expired e';
  const prefix = (s: number, duration: string) => `2026-11-29 11:11:${s}.124 UTC [5] LOG:  duration: ${duration} ms  `;
  assert.deepEqual(purgeDurations([
    prefix(13, '0.210') + 'execute sqlx_s_1: ' + sql,
    prefix(13, '5.239') + 'parse sqlx_s_1: ' + sql,
    prefix(13, '0.005') + 'execute sqlx_s_2: SELECT 1',
    prefix(12, '1.251') + 'execute sqlx_s_1: ' + sql,
    prefix(13, '0.130') + 'execute sqlx_s_1: ' + sql,
    prefix(14, '2.251') + 'execute sqlx_s_1: ' + sql,
  ].join('\n'), atUs, atUs + 1_000_000 - 1000), [0.13, 0.21]);
});
