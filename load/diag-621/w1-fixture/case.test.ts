import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { validateW1Case } from '../wal/wal-w1.ts';
import { makeW1Case, readW1Case } from './case.ts';
import type { Postgres } from './docker.ts';

const scope = { organization: randomUUID(), channels: Array.from({ length: 224 }, () => randomUUID()) };

test('W1 case reads scope and normalization from PostgreSQL and uses the #1303 first candidate', async () => {
  const psql: Postgres['psql'] = async (statement, options) => {
    if (options?.asApp) {
      assert.equal(statement, "SELECT public.fukulow_search_normalize('開発 API') AS normalized");
      return '開発 api';
    }
    assert.match(statement, /json_agg\(c\.id ORDER BY md5\(c\.id::text\)\)/);
    assert.match(statement, /WHERE r\.in_scope GROUP BY c\.organization_id/);
    return JSON.stringify(scope);
  };
  const result = await readW1Case({ psql, createAppRole: async () => '', dump: async () => '' });
  assert.deepEqual(result, {
    ...scope, candidates: ['api'], tokens: ['開発', 'api'],
    beforeAt: 'infinity', beforeId: 'ffffffff-ffff-ffff-ffff-ffffffffffff', pageSize: 20,
  });
  assert.deepEqual(validateW1Case(JSON.parse(JSON.stringify(result))), result);
});

test('W1 case requires the reference scope size as well as valid page arguments', () => {
  assert.throws(() => makeW1Case({ ...scope, channels: scope.channels.slice(1) }, '開発 api'), /224 distinct/);
  assert.throws(() => makeW1Case({ ...scope, channels: [...scope.channels.slice(1), scope.channels[1]] }, '開発 api'), /224 distinct/);
  assert.throws(() => makeW1Case({ ...scope, organization: 'invalid' }, '開発 api'), /INVALID #1303 W1/);
  assert.throws(() => makeW1Case(scope, ' '), /INVALID #1303 W1/);
});
