import assert from 'node:assert/strict';
import test from 'node:test';
import { subscriptionConfig } from './subscriptions-plan.ts';
import { awaitAggregateAfter, withReadError, cgroupUsageUsec, cpuBetween, parseSubscriptionRun, sampledCpuInWindow } from './subscriptions-record.ts';

const config = subscriptionConfig({ SUBSCRIPTION_SOCKETS: '2', CHANNELS: '2', POPULAR_CHANNELS: '1' });
const record = { channel: 0, group: 'spread', upgrade: 'opened', handshakeMs: 3, upgradeCode: null, sentAt: 70_001,
  outcome: 'subscribed', code: null, latencyMs: 9, closedAfterSubscribed: null };
const run = { config, barrierAt: 1_000, burstStartAt: 70_000, settledAt: 70_050, timedOut: false, unexpectedEvents: 0,
  records: [record, { ...record, upgrade: 'failed', upgradeCode: 1006, sentAt: null, outcome: 'not_sent', latencyMs: null }] };

test('the generator report parses only when it covers every planned socket', () => {
  assert.equal(parseSubscriptionRun(JSON.stringify(run)).records.length, 2);
  assert.throws(() => parseSubscriptionRun(JSON.stringify({ ...run, records: [record] })), /every planned socket/);
  assert.throws(() => parseSubscriptionRun(JSON.stringify({ ...run, settledAt: null })), /burst times/);
  assert.throws(() => parseSubscriptionRun(JSON.stringify({ ...run, records: [record, { ...record, outcome: 'retried' }] })), /Malformed socket/);
  assert.throws(() => parseSubscriptionRun(JSON.stringify({ ...run, records: [record, { ...record, sentAt: null }] })), /lacks sentAt/);
});

test('cgroup v2 usage parses; anything else is null', () => {
  assert.equal(cgroupUsageUsec('usage_usec 1500000\nuser_usec 1000000\nsystem_usec 500000\n'), 1_500_000);
  assert.equal(cgroupUsageUsec('cat: /sys/fs/cgroup/cpu.stat: No such file'), null);
});

test('CPU between snapshots is average cores per role; a missing or reset reading is null', () => {
  const cpu = cpuBetween({ at: 0, usageUsec: { app: 0, db: 100, generator: null } }, { at: 2000, usageUsec: { app: 3_000_000, db: 50, generator: 9 } });
  assert.deepEqual(cpu?.cores, { app: 1.5, db: null, generator: null });
  assert.equal(cpuBetween(undefined, { at: 1, usageUsec: {} }), null);
});

test('sampled CPU keeps only docker stats rows inside the host window', () => {
  const sample = (at: number, app: string) => ({ at: new Date(at).toISOString(), rows: [{ Name: 'a', CPUPerc: app }], rss: [] });
  const cpu = sampledCpuInWindow([sample(0, '900%'), sample(1000, '150%'), sample(2000, '50%'), sample(5000, '999%')], { app: 'a', db: 'd' }, 500, 2500);
  assert.deepEqual(cpu.app, { samples: 2, maxPercent: 150, meanPercent: 100 });
  assert.deepEqual(cpu.db, { samples: 0, maxPercent: null, meanPercent: null });
});

test('waiting for a post-burst aggregate polls until one appears or the timeout passes', async () => {
  const line = (at: number) => JSON.stringify({ timestamp: new Date(at).toISOString(), target: 'fukulow', fields: { event: 'metrics',
    active_websockets: 0, admission_rejections: 0, close_1001: 0, close_1011: 0, close_4001: 0, close_4003: 0, close_4008: 0,
    close_4029: 0, close_other: 0, peer_or_transport_end: 0 } });
  let reads = 0, clock = 0;
  const logs = [line(10), line(10), `${line(10)}\n${line(200)}`];
  const log = await awaitAggregateAfter(() => logs[Math.min(reads++, 2)], 100, 60_000, async ms => { clock += ms; }, () => clock);
  assert.equal(reads, 3);
  assert.match(log, /1970-01-01T00:00:00.200Z/);
  reads = 0; clock = 0;
  await awaitAggregateAfter(() => { reads++; return line(10); }, 100, 5_000, async ms => { clock += ms; }, () => clock);
  assert.equal(reads, 4);
});

test('waiting for a post-burst aggregate skips a read that lands between its metrics and admission_rejected lines', async () => {
  const metrics = JSON.stringify({ timestamp: new Date(200).toISOString(), target: 'fukulow', fields: { event: 'metrics',
    active_websockets: 0, admission_rejections: 2, close_1001: 0, close_1011: 2, close_4001: 0, close_4003: 0, close_4008: 0,
    close_4029: 0, close_other: 0, peer_or_transport_end: 0 } });
  const rejected = JSON.stringify({ timestamp: new Date(200).toISOString(), target: 'fukulow',
    fields: { event: 'admission_rejected', kind: 'watermark_channel', count: 2 } });
  let reads = 0, clock = 0;
  const logs = [metrics, `${metrics}\n${rejected}`];
  const log = await awaitAggregateAfter(() => logs[Math.min(reads++, 1)], 100, 60_000, async ms => { clock += ms; }, () => clock);
  assert.equal(reads, 2);
  assert.match(log, /admission_rejected/);
});

test('a failed app log read refuses attribution while keeping parsed aggregates', () => {
  const parsed = { aggregates: [], reasons: ['unparseable aggregate line'] };
  assert.deepEqual(withReadError(parsed, 'docker logs exited 1').reasons, ['unparseable aggregate line', 'docker logs exited 1']);
  assert.equal(withReadError(parsed), parsed);
});
