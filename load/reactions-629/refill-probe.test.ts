import assert from 'node:assert/strict';
import test from 'node:test';
import type { Stack } from '../slice5/stack.ts';
import { config } from './config.ts';
import { mockArmRuntime } from './fixtures/arm-runtime.ts';
import { refillProbe } from './refill-probe.ts';

test('the pinned A refill preserves SQL line breaks and reads Reaction arrays', t => {
  const subscribers = Array.from({ length: config.replay.sharedRefillSubscribers }, (_, i) => [`member-${i}`, '1']);
  const row = (seq: number, fields: Record<number, string>) => {
    const columns = Array<string>(31).fill('');
    columns[0] = String(seq);
    for (const [column, value] of Object.entries(fields)) columns[Number(column)] = value;
    return columns.join('\x1f');
  };
  const emoji = '{' + Array(20).fill('👍').join(',') + '}';
  const counts = '{' + Array(20).fill('1').join(',') + '}';
  mockArmRuntime(t, (_args, query) => {
    assert.match(query, /-- those ids, so FULL JOIN[^\n]*\n\s+FULL JOIN reaction_counts/);
    return [
      row(1, { 2: 'create', 12: 'message' }),
      row(2, { 2: 'reaction', 25: '2', 26: 'f', 27: emoji, 28: counts }),
      row(3, { 2: 'reaction', 25: '3', 26: 't' }),
      row(4, { 2: 'reaction', 25: '4', 26: 'f', 27: emoji, 28: '{1}' }),
      '@recipients',
      ...subscribers.map(([id, revision]) => [id, revision, 't'].join('\x1f')),
    ].join('\n');
  });
  const probe = refillProbe({ db: 'db' } as Stack, 'A', {
    organization: 'org', subscribers, generation: '', hashes: { base: '' }, tokens: [], cases: [],
  }, {
    surface: 'shared-refill', channel: { name: 'test', id: 'channel', tail: 4 }, limit: 4, depth: 0, afterSeq: 0,
  });
  assert.deepEqual(probe.probe().positions.map(({ seq, kind, hydrated }) => [seq, kind, hydrated]),
    [[1, 'create', true], [2, 'reaction', true], [3, 'reaction', true], [4, 'reaction', false]]);
});
