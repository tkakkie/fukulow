import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dbSettings, fixture, insertAutovacuumOff, nights, partA, partB, partC, partD, rounds, thresholds, validity } from './config.ts';

test('Ubuntu inherits the frozen night 3 criteria and workload', () => {
  assert.deepEqual(thresholds, {
    sendP95Ratio: 1.10, acceptedRatio: 0.90, walPerOpRatio: 1.15, storagePerMessageRatio: 1.25,
    maxAcceptedRatio: 0.90, replayP95Ratio: 1.10, replayP95LimitMs: 100, timelineP95LimitMs: 100,
    spread: 0.10, vacuumDecisionRatio: 1.25,
  });
  assert.deepEqual(validity, { minimumOfferedFraction: 0.95, maxSampleGapMs: 2500 });
  assert.deepEqual(partA, { rates: [250, 500, 1000], seconds: 60, drainSeconds: 11, idleSeconds: 5,
    cells: [{ name: 'hot-17', channels: 1, body: 'short' }, { name: 'hot-16000', channels: 1, body: 'long' },
      { name: 'many-17', channels: 200, body: 'short' }, { name: 'many-16000', channels: 200, body: 'long' }],
    retryRate: 5, retryTargets: 50, sendBurst: 10, sendRefillPerSecond: 1 });
  assert.deepEqual(partB, { vus: 128, warmupSeconds: 30, seconds: 60, cells: ['hot-17', 'many-17', 'hot-16000', 'many-16000'],
    sendBurst: 1_000_000, sendRefillPerSecond: 1_000_000, hostSaturationPercent: 90 });
  assert.deepEqual(partC, { readers: 4, warmups: 10, requests: 250, limit: 50, senderRate: 20,
    cells: ['1M-recent', '1M-deep', '100k-recent', '100k-deep'], recentWindow: 1000, wsIterations: 25 });
  assert.deepEqual(partD, { target: 'measure_topic_projection_pages', p95LimitMs: 100 });
  assert.deepEqual(fixture, { members: 4000, channels: 200, otherOrganizationReaderRate: 2,
    partAMessages: 1_000_000, perChannel: 5000, shortBody: 'Load test message', longScalars: 4000,
    replayChannels: [{ name: '1M', messages: 1_000_000 }, { name: '100k', messages: 100_000 }] });
  assert.deepEqual(dbSettings, { max_wal_size: '8GB', checkpoint_timeout: '30min' });
  assert.deepEqual(insertAutovacuumOff, ['messages', 'channel_log']);
  assert.deepEqual(rounds, [['B', 'A'], ['A', 'B'], ['B', 'A']]);
});

test('Ubuntu sessions pin the approved arms and part order', () => {
  const expected = { B: 'b975ffa0de92a256ffeb82f63af798e4c41f00f4', A: '110a52425a61301a1ddcd4ec10f5679c2b001b3d' };
  assert.deepEqual(nights.u1.parts, ['A']);
  assert.deepEqual(nights.u2.parts, ['B', 'C', 'D']);
  for (const session of [nights.u1, nights.u2]) {
    assert.deepEqual(session.commits, expected);
    assert.equal(session.hardTimeoutMinutes, 210);
    assert.match(session.scope, /Ubuntu-relative/);
  }
  assert.deepEqual([nights[1], nights[2], nights[3]], [
    { parts: ['A'], hardTimeoutMinutes: 210, commits: { B: 'b975ffa', A: 'f7fe08a' } },
    { parts: ['B', 'C', 'D'], hardTimeoutMinutes: 210, commits: { B: 'b975ffa', A: 'f7fe08a' } },
    { parts: ['C'], hardTimeoutMinutes: 210, commits: { B: 'b975ffa', A: '4542f545' } },
  ]);
});
