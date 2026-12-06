import assert from 'node:assert/strict';
import test from 'node:test';
import { replayDatabase } from './replay-database.ts';

const stack = { app: 'app', db: 'db', network: 'replay' };
const containers = {
  app: {
    Id: 'fixed-app-id', State: { Running: true },
    Config: { Env: ['DATABASE_URL=postgres://runtime:fixture-password@db:5432/fukulow'] },
    NetworkSettings: { Networks: { replay: { NetworkID: 'network-id', Aliases: ['app'] } } },
  },
  db: {
    Id: 'fixed-db-id', State: { Running: true }, Config: { Env: [] },
    NetworkSettings: { Networks: { replay: { NetworkID: 'network-id', Aliases: ['db'] } } },
  },
};
const read = (id: string) => containers[id as keyof typeof containers];

test('ties observer routing to the pinned arm network and database alias', () => {
  const database = replayDatabase(stack, 'observer', 'refill', 'purger', read);
  assert.equal(database.app, 'fixed-app-id');
  assert.equal(database.db, 'fixed-db-id');
  assert.deepEqual(database.roles, { api: 'runtime', purger: 'purger', refill: 'refill' });

  assert.throws(() => replayDatabase(stack, 'observer', 'refill', 'purger', id => id === 'db'
    ? { ...read(id), NetworkSettings: { Networks: { replay: { NetworkID: 'other-network', Aliases: ['db'] } } } }
    : read(id)), /Cannot identify/);
  assert.throws(() => replayDatabase(stack, 'observer', 'refill', 'purger', id => id === 'app'
    ? { ...read(id), Config: { Env: ['DATABASE_URL=postgres://runtime@other-db/fukulow'] } }
    : read(id)), /Cannot identify/);
});
