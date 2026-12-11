import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filledDescription, type Variant } from './body.ts';
import { sampleHttp, summarizeHttp } from './http-samples.ts';
import { selectMembers } from './members.ts';

const generation = 'generation';
const fixture = { generation, channels: Array.from({ length: 200 }, (_, i) => `channel-${i}`) };
const members = selectMembers(4).map(({ memberId }, i) => ({ memberId, token: `fixture-token-${i}` }));
const window = { clients: 4, duration: 1, warmups: 0, serial: 0 };

for (const variant of ['base', 'W0', 'W1'] as const satisfies readonly Variant[]) {
  test(`${variant} validates every client's Channel list with its own session and body evidence`, async t => {
    const tokens: string[] = [];
    t.mock.method(performance, 'now', () => tokens.length < members.length ? 0 : 1_001);
    t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
      const index = tokens.length;
      tokens.push(new Headers(options.headers).get('authorization')!);
      const description = variant === 'base' ? undefined : variant === 'W0' ? null : filledDescription;
      const channels = fixture.channels.map((id, i) => ({
        id, name: 'load-' + i, history_generation: generation, unread_count: index, description,
      }));
      if (index === 3) {
        if (variant === 'base') channels.pop();
        if (variant === 'W0') channels[199] = channels[0];
        if (variant === 'W1') channels[199].description = '🦉'.repeat(249);
      }
      return Response.json({ history_generation: generation, channels });
    });
    const raw = await sampleHttp({ url: 'http://fixture.invalid/channels', fixture, variant }, members, window);
    const result = summarizeHttp(raw, window);
    assert.deepEqual(tokens, members.map(member => `Bearer ${member.token}`));
    assert.deepEqual(result.memberResults.map(row => row.memberId), members.map(member => member.memberId));
    assert.equal(new Set(result.memberResults.slice(0, 3).map(row => row.bodies[0]?.content)).size, 3);
    assert.ok(result.memberResults.slice(0, 3).every(row => row.bodies.length === 1 && !row.problems.length));
    assert.deepEqual(result.memberResults[3].bodies, []);
    const problem = { base: /Visible Channel count/, W0: /Channel identity/, W1: /250 Unicode scalars/ }[variant];
    assert.match(result.memberResults[3].problems[0], problem);
    assert.deepEqual(result.statuses, { '200': 4 });
  });
}

test('HTTP TPS counts only successful responses completed within the concurrent window', async t => {
  let attempts = 0;
  t.mock.method(performance, 'now', () => attempts < 5 ? 0 : 1_001);
  t.mock.method(AbortSignal, 'timeout', () => attempts === 2 ? AbortSignal.abort() : new AbortController().signal);
  t.mock.method(globalThis, 'fetch', async () => {
    attempts++;
    if (attempts === 2) return new Response(null, { status: 503 });
    const response = Response.json({ history_generation: generation,
      channels: fixture.channels.map(id => ({ id, history_generation: generation, unread_count: 0 })) });
    if (attempts === 3 || attempts === 4) t.mock.method(response, 'arrayBuffer', async () => { throw new Error('body interrupted'); });
    return response;
  });
  const singleClient = { ...window, clients: 1 };
  const raw = await sampleHttp({ url: 'http://fixture.invalid/channels', fixture, variant: 'base' }, members.slice(0, 1), singleClient);
  const result = summarizeHttp(raw, singleClient);
  assert.deepEqual(result.statuses, { '200': 2, '503': 1, timeout: 1, transport: 1 });
  assert.equal(raw.completedInWindow, 1);
  assert.equal(result.tps, 1);
});
