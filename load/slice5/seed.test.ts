import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seed } from './stack.ts';

const organization = '11111111-0000-4000-8000-000000000001';
const otherOrganization = '11111111-0000-4000-8000-000000000002';
const stableIds = ['15800000-0000-4000-8000-000000000001', '15800000-0000-4000-8000-000000000002'];
const apiIds = ['22222222-0000-4000-8000-000000000001', '22222222-0000-4000-8000-000000000002'];

for (const channelIds of [stableIds, undefined]) {
  test(channelIds ? 'seed assigns stable Channel IDs on insert' : 'seed without stable IDs creates the same Channels over HTTP', async t => {
    const channelRequests: unknown[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, { body, headers }: RequestInit) => {
      if (url.endsWith('/setup')) return Response.json({}, { status: 201 });
      const input = JSON.parse(body as string);
      if (url.endsWith('/native/session')) {
        const org = input.email === 'seed@example.invalid' ? organization : otherOrganization;
        return Response.json({ token: 'fixture-token', identity: { organizations: [{ organization_id: org }] } });
      }
      assert.equal(url, `http://fixture.invalid/api/v1/orgs/${organization}/channels`);
      assert.equal((headers as Record<string, string>).Authorization, 'Bearer fixture-token');
      channelRequests.push(input);
      return Response.json({ id: apiIds[channelRequests.length - 1] }, { status: 201 });
    });

    const channelSql: string[] = [];
    const seeded = await seed({ base: 'http://fixture.invalid', env: { LOAD_SETUP_TOKEN: 'fixture-setup' }, sql(query) {
      if (query.includes('INSERT INTO account_sessions')) return '';
      channelSql.push(query);
      assert.match(query, /INSERT INTO channels\s*\(organization_id, id, name, visibility\)/);
      return String(stableIds.length);
    } }, { members: 1, channels: apiIds.length, ...(channelIds && { channelIds }) });

    assert.deepEqual(seeded.channels, channelIds ?? apiIds);
    if (channelIds) {
      assert.deepEqual(channelRequests, []);
      assert.equal(channelSql.length, 1);
      for (const [i, id] of channelIds.entries())
        assert.ok(channelSql[0].includes(`('${organization}', '${id}', 'load-${i}', 'public')`));
    } else {
      assert.deepEqual(channelSql, []);
      assert.deepEqual(channelRequests, apiIds.map((_, i) => ({ name: `load-${i}`, visibility: 'public' })));
    }
  });
}
