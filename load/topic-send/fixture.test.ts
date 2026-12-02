import assert from 'node:assert/strict';
import test from 'node:test';
import { fingerprint, type TopicFixture } from './fixture.ts';

const fixture = { organization: '00000000-0000-0000-0000-000000000001',
  chain: { version: 202, channel: '00000000-0000-0000-0000-000000000002' },
  roots: [] } as unknown as TopicFixture;

test('clone fingerprint requires the approved Member, Topic, root and sequence counts', () => {
  const valid = { members: 4000, topics: 202, roots: 100, head: 302, membersDigest: '1'.repeat(64), topicsDigest: '2'.repeat(64), rootsDigest: '4'.repeat(64) };
  const query = (overrides = {}) => JSON.stringify({ ...valid, ...overrides });
  const first = fingerprint(query, fixture);
  assert.equal(fingerprint(query, fixture).checksum, first.checksum);
  assert.notEqual(fingerprint(() => query({ topicsDigest: '3'.repeat(64) }), fixture).checksum, first.checksum);
  for (const change of [{ members: 3999 }, { topics: 201 }, { roots: 99 }, { head: 301 }])
    assert.throws(() => fingerprint(() => query(change), fixture), /clone counts/);
});
