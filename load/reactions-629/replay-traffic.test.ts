import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from './config.ts';
import type { ReplayFixture } from './replay-fixture.ts';
import { replayUnits } from './replay-schedule.ts';
import { socketSlot, withSerialReplayPages } from './replay-traffic.ts';

test('account allocation keeps warm-up and timed controls below both bursts', () => {
  const { readers, timedRequestsPerBlock: count, discardedWarmupsPerReaderPerBlock: warmups } = config.replay;
  const accounts = new Map<number, number[]>();
  for (const cohort of [0, 1]) {
    for (let lane = 0; lane < readers; lane++) {
      const used = new Set<number>();
      for (let ordinal = 0; ordinal < warmups + count / readers; ordinal++) {
        const { reader, socket } = socketSlot(cohort, lane, ordinal);
        if (!used.has(reader)) assert.equal(accounts.has(reader), false);
        used.add(reader);
        const frames = accounts.get(reader) ?? [0, 0];
        frames[socket] += 2; // Subscribe and Unsubscribe.
        accounts.set(reader, frames);
      }
    }
  }
  for (const frames of accounts.values()) {
    assert.ok(frames.every(value => value < 300));
    assert.ok(frames[0] + frames[1] < 600);
  }
  assert.equal(accounts.size, 2 * readers * 2);
  assert.throws(() => socketSlot(0, 0, 500), /Account allocation/);
});

test('protocol log batches preserve the complete REST schedule and cursor order', async () => {
  const fixture: ReplayFixture = { organization: 'org', generation: 'generation', tokens: [], cases: [
    { id: 'channel', name: '100k', base: 100_000, tail: 100_000 },
    { id: 'large', name: '1M', base: 1_000_000, tail: 1_000_000 },
  ], hashes: { base: 'hash' }, subscribers: [] };
  const unit = replayUnits('a', fixture).find(unit => unit.surface === 'rest-50')!;
  const positions: [number, number][] = [];
  const batches: number[] = [];
  await withSerialReplayPages({ base: 'http://unused' } as Parameters<typeof withSerialReplayPages>[0], 'A', fixture,
    { ...unit, page(lane, ordinal) { positions.push([lane, ordinal]); return unit.page(lane, ordinal); } }, 0,
    async pages => { batches.push(pages.length); });
  const { readers, timedRequestsPerBlock: count, discardedWarmupsPerReaderPerBlock: warmups, protocolBatchSize } = config.replay;
  assert.deepEqual(batches, Array(count / protocolBatchSize).fill(protocolBatchSize));
  assert.deepEqual(positions, Array.from({ length: readers }, (_, lane) =>
    Array.from({ length: count / readers }, (_, i) => [lane, warmups + i])).flat());
});
