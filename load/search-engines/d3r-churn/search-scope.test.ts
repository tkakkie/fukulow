import assert from 'node:assert/strict';
import { test } from 'node:test';
import { channel, org, uuid } from '../seed.ts';
import { checkSearchScope, provisionSendChannels, searchScopeSql, type ScopeIdentity } from './search-scope.ts';
import { searchStage, sequence, type RunStage } from './sequence.ts';

function fixture() {
  const base = [...Array.from({length: 20}, (_, i) => channel(1, i * 2)), ...[5, 15, 25, 35].map(i => channel(1, i))];
  const sendIds = Array.from({length: 200}, (_, i) => uuid(30_000 + i));
  const visible = [...base];
  const sql = (text: string) => {
    if (text === searchScopeSql) return `${org(1)}\n${JSON.stringify([[...visible].reverse(), true])}`;
    assert.match(text, /INSERT INTO public\.channels \(organization_id, id, name, visibility\)/);
    assert.match(text, /gen_random_uuid\(\), 'load-churn-' \|\| n, 'public'\s+FROM generate_series\(1, 200\)/);
    assert.ok(text.includes(org(1)));
    visible.push(...sendIds);
    return `${org(1)}\n${JSON.stringify(sendIds)}`;
  };
  return {visible, sendIds, sql};
}

test('Search sees the same 224 Channels in W0, W1 and W2 after Send Channel provisioning', async () => {
  const {visible, sendIds, sql} = fixture();
  const recorded = new Map<string, ScopeIdentity>();
  const record = (stage: string) => (scope: ScopeIdentity) => { recorded.set(stage, scope); };
  const provisioned = provisionSendChannels(sql, record('base'));
  assert.deepEqual(provisioned.sendIds, sendIds);
  const checkScope = (stage: RunStage) => checkSearchScope(sql, stage, provisioned.expected, record(stage));
  await sequence('formal', {
    checkScope, sql: async () => {},
    snapshot: async id => {
      assert.equal(recorded.get(searchStage(id))?.channelCount, 224);
    },
    sends: async () => {
      assert.equal(recorded.get('W1 Sends')?.channelCount, 224);
      assert.ok(provisioned.sendIds.every(id => visible.includes(id)));
      visible.reverse(); // Identity does not depend on PostgreSQL's row order.
      return true;
    },
    model: async () => { assert.equal(recorded.get('W2 MODEL')?.channelCount, 224); },
    idle: async () => {},
  });
  assert.equal(recorded.get('base')?.channelCount, 24);
  assert.equal(new Set([...recorded.values()].filter(scope => scope.channelCount === 224).map(scope => scope.sha256)).size, 1);
});

test('a same-count Channel substitution stops W1 before Search sampling and records the divergent scope', async () => {
  const {visible, sql} = fixture();
  const {expected} = provisionSendChannels(sql, () => {});
  const seen: string[] = [];
  const recorded: ScopeIdentity[] = [];
  await assert.rejects(sequence('rehearsal', {
    checkScope: stage => checkSearchScope(sql, stage, expected, scope => recorded.push(scope)),
    sql: async () => {},
    snapshot: async id => { seen.push(id); },
    sends: async () => { visible[0] = uuid(50_000); return true; },
    model: async () => { assert.fail('MODEL started after the scope changed'); },
    idle: async () => { assert.fail('Idle started after the scope changed'); },
  }), /W1 Search setup failure: Search scope differs/);
  assert.deepEqual(seen, ['W0']);
  assert.equal(recorded[2].channelCount, 224);
  assert.notEqual(recorded[2].sha256, recorded[0].sha256);
});
