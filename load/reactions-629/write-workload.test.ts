import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { config, type Arm } from './config.ts';
import type { WriteOrganization } from './write-fixture.ts';
import { judgeWriteLatency } from './write-latency.ts';
import { requireReactionWrites, type WriteSamples } from './write-workload.ts';

test('candidate preflight fails closed when Reaction writes are disabled', async t => {
  let enabled = false;
  const server = createServer((request, response) => {
    assert.equal(request.url, '/api/v1/orgs/org/channels/channel/messages/target/reactions');
    assert.equal(request.headers.authorization, 'Bearer token');
    response.writeHead(enabled ? 400 : 503, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: enabled ? 'invalid_input' : 'reaction_writes_disabled' }));
  });
  t.after(() => server.close());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const org = { organization: 'org', channel: 'channel', targets: ['target'], actors: [{ token: 'token' }] } as WriteOrganization;
  const signal = new AbortController().signal;
  await assert.rejects(requireReactionWrites(base, org, signal), /Candidate disables Reaction writes/);
  enabled = true;
  await requireReactionWrites(base, org, signal);
});

test('P-R3 requires all four latency samples and checks absolute and relative budgets', () => {
  const { durationSeconds, reactionsPerSecond, sendsPerSecond } = config.reclaim;
  const samples = (arm: Arm, ack: number, delivery: number): WriteSamples => {
    const send = durationSeconds * sendsPerSecond;
    const reaction = arm === 'A' ? durationSeconds * reactionsPerSecond : 0;
    return {
      issued: { send, reaction }, faults: {}, sendAckMs: Array<number>(send).fill(ack),
      sendToPeerMs: Array<number>(send).fill(delivery), reactionResponseMs: Array<number>(reaction).fill(150),
      reactionToSubscriberMs: Array<number>(reaction).fill(250),
    };
  };
  const B = samples('B', 80, 180);
  const A = samples('A', 88, 198);
  assert.equal(judgeWriteLatency({ A, B }).status, 'PASS');
  A.reactionResponseMs.fill(151);
  A.sendAckMs.fill(89);
  const result = judgeWriteLatency({ A, B });
  assert.equal(result.status, 'FAIL');
  assert.deepEqual(result.failures, ['sendAckMs p95 regression', 'sendAckMs p99 regression', 'reactionResponseMs p95 absolute']);
  A.reactionToSubscriberMs.pop();
  assert.equal(judgeWriteLatency({ A, B }).status, 'INVALID');
});
