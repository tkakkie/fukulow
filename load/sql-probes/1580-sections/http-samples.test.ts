import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import type { Sample } from '../1579-channel-list/http-samples.ts';
import { selectMembers } from '../1579-channel-list/members.ts';
import { fixtureChannelIds } from './fixture.ts';
import { sampleSections, summarizeSections } from './http-samples.ts';

test('the sections sampler keeps Member sessions distinct and counts unexpected W1 2xx statuses', async () => {
  const [one, two] = selectMembers(4);
  const members = [{ memberId: one.memberId, token: 'one' }, { memberId: two.memberId, token: 'two' }];
  const channels = fixtureChannelIds(), calls = new Map<string, number>();
  const response: typeof globalThis.fetch = async (_url, request) => {
    const token = new Headers(request?.headers).get('Authorization')!;
    const count = (calls.get(token) ?? 0) + 1;
    calls.set(token, count);
    if (token === 'Bearer two' && count === 2) return new Response(null, { status: 204 });
    return Response.json({ generation: token === 'Bearer one' ? '1' : '2', sections: [],
      other_channel_ids: channels, muted_channel_ids: channels });
  };
  const fetch = mock.method(globalThis, 'fetch', response);
  try {
    const window = { clients: 2, duration: 0, warmups: 0, serial: 2 };
    const raw = await sampleSections({ url: 'http://fixture/me/sections', channels, variant: 'W1' }, members, window);
    const result = summarizeSections(raw, window, 'W1');
    assert.deepEqual([...calls.keys()], ['Bearer one', 'Bearer two']);
    assert.equal(result.bad200, 1);
    assert.equal(result.statuses['204'], 1);
    assert.deepEqual(result.memberResults.map(member => member.successes), [2, 1]);
    assert.ok(result.memberResults.every(member => member.problems.length === 0 && member.bodies.length === 1));
    assert.notEqual(result.memberResults[0].bodies[0].content, result.memberResults[1].bodies[0].content);
  } finally {
    fetch.mock.restore();
  }
});

test('sections latencies exclude non-2xx, transport errors, timeouts and warm-ups', () => {
  const samples: Sample[] = [[500, 1, 0], [200, 2, null, 'transport'], [null, 1000, null, 'timeout'],
    [200, 10, 100], [201, 20, 100]];
  const raw = { completedInWindow: 2, memberSamples: [{ memberId: 'reader', warmups: [[500, 3, 0]] as Sample[],
    samples, bodies: [], problems: [] }] };
  const serial = { clients: 1, duration: 0 }, level = { clients: 1, duration: 30 };
  for (const [variant, window] of [['base', serial], ['W0', serial], ['W0', level], ['W1', serial]] as const) {
    const result = summarizeSections(raw, window, variant);
    assert.deepEqual(result.latency, { p50: 10, p95: 20, p99: 20 });
    assert.deepEqual(result.statuses, { '200': 1, '201': 1, '500': 2, transport: 1, timeout: 1 });
    assert.equal(result.failures, 4);
    assert.equal(result.sampleCount, 5);
    assert.equal(result.warmupCount, 1);
  }
  const concurrent = summarizeSections(raw, level, 'W1');
  assert.deepEqual(concurrent.latency, { p50: 10, p95: 10, p99: 10 });
  assert.equal(concurrent.bad200, 4);
});

test('a W1 level with no HTTP 200 successes has no latency statistics', () => {
  const samples: Sample[] = [[201, 10, 100], [500, 20, 0], [200, 1000, null, 'timeout']];
  const raw = { completedInWindow: 1, memberSamples: [{ memberId: 'reader', warmups: [], samples, bodies: [], problems: [] }] };
  const result = summarizeSections(raw, { clients: 1, duration: 30 }, 'W1');
  assert.equal(result.latency, null);
  assert.equal(result.bad200, samples.length);
});
