import assert from 'node:assert/strict';
import { test } from 'node:test';
import { poolStopMonitor, sendAdmission, type PoolStop } from './revocation-holds-m1-stop.ts';

const sample = (sequence: number, inUse = 20, arrivalLag = 0) => ({
  at: sequence * 1000 + arrivalLag, wallMs: sequence * 1000, fields: { sample_sequence: sequence, in_use: inUse },
});

test('S1 stops only at three consecutive 20-of-20 pool samples', () => {
  const stops: PoolStop[] = [];
  const monitor = poolStopMonitor([0, 0], stop => stops.push(stop));
  monitor.open(1000);
  for (const s of [sample(1), sample(2), sample(3, 19), sample(4), sample(6), sample(7)]) monitor.sample(s);
  assert.deepEqual(stops, []);
  monitor.sample(sample(8));
  monitor.sample(sample(9));
  assert.deepEqual(stops, [{ rule: 'S1', samples: [sample(6), sample(7), sample(8)] }]);
});

test('S1 excludes setup and samples after the holds-end check by server time', () => {
  const stops: PoolStop[] = [];
  const monitor = poolStopMonitor([-1, 1], stop => stops.push(stop));
  monitor.sample(sample(1));
  monitor.open(3_001);
  monitor.closeAt(6_000);
  for (const s of [sample(2, 20, 10_000), sample(3, 20, 10_000), sample(4), sample(5), sample(6), sample(7)]) monitor.sample(s);
  assert.deepEqual(stops, []);
});

const send = (endedAt: number, status = 503, error = 'send admission unavailable') =>
  ({ clientMessageId: 'one', sender: 'sender', startedAt: 0, endedAt, status, error });

test('S2 sums all send kinds and stops above each cell baseline only', () => {
  const log = { metrics: [{ at: 12, wallMs: 11, fields: {} }], admissionRejected: new Map([['watermark', 9]]) };
  const evaluate = (cell: 'H2048' | 'Hcap') => sendAdmission(cell, log, [send(10)], [0, 0]);
  assert.equal(evaluate('H2048').aboveBaseline, false);
  log.admissionRejected.set('send_channel', 1);
  assert.equal(evaluate('H2048').aboveBaseline, true);
  log.admissionRejected.set('send_reply', 2);
  assert.equal(evaluate('Hcap').aboveBaseline, false);
  log.admissionRejected.set('send_dm', 1);
  assert.equal(evaluate('Hcap').aboveBaseline, true);
  assert.deepEqual(evaluate('Hcap').byKind, { send_channel: 1, send_reply: 2, send_dm: 1 });
  assert.equal(evaluate('Hcap').source, 'metrics');
});

test('S2 falls back to exact client admission errors without a verified late metrics event', () => {
  const log = { metrics: [{ at: 1000, wallMs: 20, fields: {} }], admissionRejected: new Map([['send_channel', 99]]) };
  const sends = [send(1), send(19, 429), send(19, 503, 'other')];
  const fallback = sendAdmission('Hcap', log, sends, [-1, 1]);
  assert.equal(fallback.source, 'client stall sends');
  assert.deepEqual(fallback.byKind, { send_channel: 1 });
  assert.equal(fallback.aboveBaseline, false);
  assert.equal(sendAdmission('H2048', log, sends, [-1, 1]).aboveBaseline, true);
  assert.equal(sendAdmission('Hcap', log, sends, [0, 1]).total, 99);
});
