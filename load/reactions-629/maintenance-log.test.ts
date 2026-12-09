import assert from 'node:assert/strict';
import test from 'node:test';
import { maintenanceIntervals } from './maintenance-log.ts';
import { judgeMaintenance } from './maintenance.ts';

const line = (time: string, message: string) => `2026-12-06 ${time} UTC [42] LOG:  ${message}`;
const center = Date.parse('2026-12-06T00:00:05.000Z');
const block = { startMs: center, endMs: center + 5 };

test('traces overlapping checkpoints and multiline autovacuum logs', () => {
  const checkpoint = line('00:00:04.000', 'checkpoint starting: time');
  assert.equal(judgeMaintenance('rest-50', block, maintenanceIntervals(checkpoint)).status, 'INVALID');
  assert.equal(judgeMaintenance('rest-50', block, maintenanceIntervals([
    checkpoint, line('00:00:04.500', 'checkpoint complete: wrote 32 buffers'),
    line('00:00:05.011', 'automatic vacuum of table "fukulow.public.messages": index scans: 0'),
    '\tbuffer usage: 1 hits, 3 misses, 0 dirtied',
    '\tavg read rate: 0.00 MB/s, avg write rate: 0.00 MB/s',
    '\tsystem usage: CPU: user: 0.00 s, system: 0.00 s, elapsed: 0.01 s',
  ].join('\n'))).status, 'INVALID');
  assert.equal(judgeMaintenance('rest-50', block, maintenanceIntervals([
    checkpoint, line('00:00:04.500', 'checkpoint complete: wrote 32 buffers'),
    line('00:00:05.011', 'checkpoint skipped because system is idle'),
  ].join('\n'))).status, 'PASS');
  assert.equal(maintenanceIntervals(line('00:00:05.011', 'checkpoint complete: wrote 32 buffers')), null);
});

test('traces aggressive, wraparound and analyze log records', () => {
  for (const [label, kind] of [
    ['aggressive vacuum', 'autovacuum'],
    ['aggressive vacuum to prevent wraparound', 'autovacuum'],
    ['analyze', 'autoanalyze'],
  ]) {
    const intervals = maintenanceIntervals([
      line('00:00:05.011', `automatic ${label} of table "fukulow.public.messages":`),
      '\tsystem usage: CPU: user: 0.00 s, system: 0.00 s, elapsed: 0.01 s',
    ].join('\n'));
    assert.deepEqual(intervals, [{ kind, startMs: center - 9, endMs: center + 11, relation: 'public.messages' }]);
    assert.equal(judgeMaintenance('rest-50', block, intervals).status, 'INVALID');
  }
});
