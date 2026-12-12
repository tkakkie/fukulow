import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { summarizeHttp } from '../1579-channel-list/http-samples.ts';
import { selectMembers } from '../1579-channel-list/members.ts';
import { fixtureChannelIds } from './fixture.ts';
import { layoutStatus, sampleSections } from './http-samples.ts';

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
    const result = summarizeHttp(raw, window, layoutStatus('W1'));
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
