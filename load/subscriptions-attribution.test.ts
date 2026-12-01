import assert from 'node:assert/strict';
import test from 'node:test';
import { attribute, parseAggregates } from './subscriptions-attribution.ts';

const iso = (ms: number) => new Date(ms).toISOString();
const metrics = (at: number, close1011: number, total: number) => JSON.stringify({ timestamp: iso(at), level: 'INFO', target: 'fukulow',
  fields: { event: 'metrics', interval_seconds: 60, active_websockets: 512, close_1001: 0, close_1011: close1011, close_4001: 0,
    close_4003: 0, close_4008: 0, close_4029: 0, close_other: 0, peer_or_transport_end: 0, admission_rejections: total } });
const rejected = (at: number, kind: string, count: number) =>
  JSON.stringify({ timestamp: iso(at), level: 'INFO', target: 'fukulow', fields: { event: 'admission_rejected', kind, count } });
const other = JSON.stringify({ timestamp: iso(5), level: 'INFO', target: 'fukulow', fields: { event: 'websocket_closed', code: '1011' } });
const window = { barrierAt: 1_000, burstStartAt: 70_000, settledAt: 75_000 };
// One earlier rejection before the barrier proves the delta, not the absolute count, is attributed.
const bracketed = (close1011: number, channel: number, global: number) => [
  metrics(500, 1, 1), rejected(500, 'socket', 1), other,
  metrics(60_000, 1, 1), rejected(60_000, 'socket', 1),
  metrics(120_000, 1 + close1011, 1 + channel + global), rejected(120_000, 'socket', 1),
  ...(channel ? [rejected(120_000, 'watermark_channel', channel)] : []), ...(global ? [rejected(120_000, 'watermark_global', global)] : []),
].join('\n');

test('aggregates group admission_rejected rows under their metrics row; absent kinds are zero', () => {
  const { aggregates, reasons } = parseAggregates(bracketed(3, 1, 2));
  assert.deepEqual(reasons, []);
  assert.equal(aggregates.length, 3);
  assert.deepEqual(aggregates[2].admissions, { socket: 1, watermark_channel: 1, watermark_global: 2 });
  assert.equal(aggregates[2].closes.close_1011, 4);
});

test('complete coverage attributes Channel and global rejections and counts unattributed 1011 separately', () => {
  const result = attribute(parseAggregates(bracketed(5, 1, 2)), window, { client1011: 5, incomplete: 0 });
  assert.equal(result.attributed, true);
  assert.deepEqual([result.channelRejections, result.globalRejections, result.unattributed1011], [1, 2, 2]);
  assert.deepEqual(result.bracket, { beforeAt: 60_000, afterAt: 120_000 });
  assert.equal(result.serverDeltas?.admissions.socket, 0);
});

test('zero rejections attribute as zero, with every 1011 unattributed', () => {
  const result = attribute(parseAggregates(bracketed(2, 0, 0)), window, { client1011: 2, incomplete: 0 });
  assert.deepEqual([result.attributed, result.channelRejections, result.globalRejections, result.unattributed1011], [true, 0, 0, 2]);
});

const refusedFor = (log: string, client = { client1011: 3, incomplete: 0 }, burst = window) => {
  const result = attribute(parseAggregates(log), burst, client);
  assert.equal(result.attributed, false);
  assert.deepEqual([result.channelRejections, result.globalRejections, result.unattributed1011], [null, null, null]);
  return result.reasons;
};

test('attribution is refused without an aggregate between the barrier and the burst', () => {
  const log = bracketed(3, 1, 2).split('\n').filter(line => !line.includes(iso(60_000))).join('\n');
  assert.ok(refusedFor(log).includes('no server aggregate between the barrier and the burst'));
});

test('attribution is refused without an aggregate after the outcomes settled', () => {
  const log = bracketed(3, 1, 2).split('\n').filter(line => !line.includes(iso(120_000))).join('\n');
  assert.ok(refusedFor(log).includes('no server aggregate after the outcomes settled'));
});

test('attribution is refused while sockets are incomplete, but server deltas stay visible', () => {
  const result = attribute(parseAggregates(bracketed(3, 1, 2)), window, { client1011: 3, incomplete: 1 });
  assert.equal(result.attributed, false);
  assert.match(result.reasons.join(), /incomplete sockets/);
  assert.equal(result.serverDeltas?.admissions.watermark_global, 2);
});

test('attribution is refused when server and client 1011 counts disagree', () => {
  assert.ok(refusedFor(bracketed(4, 1, 2)).includes('server 1011 Closes differ from client-visible 1011 Closes'));
  assert.ok(refusedFor(bracketed(1, 1, 1), { client1011: 1, incomplete: 0 }).includes('more watermark rejections than client 1011 Closes'));
});

test('attribution is refused for a torn aggregate, a counter reset or an unreadable aggregate line', () => {
  const torn = bracketed(3, 1, 2).replace('"admission_rejections":4', '"admission_rejections":5');
  assert.ok(refusedFor(torn).includes('torn bracketing aggregate'));
  const restarted = [metrics(60_000, 9, 0), metrics(120_000, 3, 3), rejected(120_000, 'watermark_global', 3)].join('\n');
  assert.ok(refusedFor(restarted).includes('server counter decreased (restart or log loss)'));
  const broken = `${bracketed(3, 1, 2)}\n{"fields":{"event":"metrics"`;
  assert.ok(refusedFor(broken).includes('unparseable aggregate line'));
  const orphan = `${rejected(10, 'watermark_global', 1)}\n${bracketed(3, 1, 2)}`;
  assert.ok(refusedFor(orphan).includes('admission_rejected before any metrics aggregate'));
});

test('attribution is refused for an inconsistent burst window', () => {
  assert.ok(refusedFor(bracketed(3, 1, 2), undefined, { barrierAt: 1_000, burstStartAt: 80_000, settledAt: 75_000 })
    .includes('invalid burst window'));
});
