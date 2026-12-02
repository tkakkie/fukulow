import assert from 'node:assert/strict';
import test from 'node:test';
import { client1011, distribution, summarizeOutcomes, type SocketRecord } from './subscriptions-outcomes.ts';

const socket = (overrides: Partial<SocketRecord>): SocketRecord => ({ channel: 0, group: 'spread', upgrade: 'opened', handshakeMs: 5,
  upgradeCode: null, sentAt: 1000, outcome: 'subscribed', code: null, latencyMs: 20, closedAfterSubscribed: null, ...overrides });

test('nearest-rank distribution with cumulative buckets', () => {
  const d = distribution([30, 10, 20, 1200, 40]);
  assert.deepEqual([d.count, d.min, d.p50, d.p90, d.p99, d.max], [5, 10, 30, 1200, 1200, 1200]);
  assert.equal(d.mean, 260);
  assert.deepEqual(d.buckets.find(([edge]) => edge === 'le_50'), ['le_50', 4]);
  assert.deepEqual(d.buckets.at(-1), ['count', 5]);
  assert.deepEqual(distribution([]).p50, null);
});

test('outcomes separate 1011, other Closes, error events, incomplete and upgrade failures', () => {
  const summary = summarizeOutcomes([
    socket({}),
    socket({ group: 'concentrated', sentAt: 1004, latencyMs: 1001, outcome: 'close', code: 1011 }),
    socket({ outcome: 'close', code: 1006, latencyMs: 300 }),
    socket({ outcome: 'error', code: 'subscription_limit' }),
    socket({ outcome: 'incomplete', latencyMs: null }),
    socket({ upgrade: 'failed', upgradeCode: 1006, handshakeMs: null, sentAt: null, outcome: 'not_sent', latencyMs: null }),
    socket({ upgrade: 'timeout', handshakeMs: null, sentAt: null, outcome: 'not_sent', latencyMs: null }),
    socket({ sentAt: null, outcome: 'not_sent', code: 4001, latencyMs: null }),
    socket({ closedAfterSubscribed: 1011 }),
  ]);
  assert.deepEqual([summary.sockets, summary.opened, summary.subscribed, summary.close1011, summary.otherCloses,
    summary.errorEvents, summary.incomplete, summary.upgradeFailures, summary.closedBeforeBurst], [9, 7, 2, 1, 1, 1, 1, 2, 1]);
  assert.deepEqual(summary.upgradeFailuresByCode, { 1006: 1, timeout: 1 });
  assert.deepEqual(summary.closedBeforeBurstByCode, { 4001: 1 });
  assert.deepEqual(summary.closesBeforeSubscribedByCode, { 1011: 1, 1006: 1 });
  assert.deepEqual(summary.errorEventsByCode, { subscription_limit: 1 });
  assert.equal(summary.launched, 6);
  assert.equal(summary.launchSpanMs, 4);
  assert.equal(summary.latencyMs.close1011.p50, 1001);
  assert.equal(summary.latencyMs.subscribed.count, 2);
  assert.equal(summary.groups.concentrated.close1011, 1);
  // 1011 after `subscribed` is still client-visible 1011, kept apart in closedAfterSubscribedByCode.
  assert.equal(client1011(summary), 2);
});
