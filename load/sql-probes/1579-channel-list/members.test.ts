import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectMembers } from './members.ts';
import { clients, workload } from './options.ts';

test('HTTP levels use stable prefixes of the same distinct D fixture Members with the hot reader first', () => {
  const selected = selectMembers(16);
  assert.deepEqual(selected, selectMembers(16));
  assert.equal(new Set(selected.map(member => member.memberId)).size, 16);
  assert.deepEqual(selected[0], { memberId: '15790000-0000-4000-8000-000000000001', email: 'reader@example.invalid' });
  assert.deepEqual(selected.slice(1).map(member => member.email),
    Array.from({ length: 15 }, (_, i) => `member-${i}@example.invalid`));
  for (const level of clients) assert.deepEqual(selectMembers(level), selected.slice(0, level));
  assert.equal(workload('smoke').members, 17);
});
