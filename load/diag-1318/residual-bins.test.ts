import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBins } from './residual-bins.ts';
import type { Tick } from './residual-signals.ts';
import type { Send } from './residual-traffic.ts';

const start = 100_000;
const sends: Send[] = Array.from({length: 2500}, (_, id) => {
  const issued = start + id * 4, timeout = id >= 750 && id < 1000;
  return {id, issued, end: issued + (timeout ? 10_000 : 20), status: timeout ? 0 : 201,
    code: timeout ? 1050 : 0, outcome: timeout ? 'timeout' : '201'};
});
const ticks = (highAt: number[], blockerAt: number[] = []): Tick[] => Array.from({length: 12}, (_, i) => {
  const offset = i - 2, at = start + offset * 1000 + 10;
  return {target: at, at, pgAt: at, awaitMs: 5, ioPsi: 5, queue: 1, io: highAt.includes(offset),
    cpu: highAt.includes(offset), queueing: blockerAt.includes(offset), vacuum: false, checkpoint: false};
});

test('bins count Send issue cohorts and require I/O and CPU to rise before slow onset', () => {
  const [before] = buildBins(sends, ticks([1, 2]), start, [], 10);
  assert.equal(before.issued, 2500);
  assert.equal(before.timeouts, 250);
  assert.equal(before.exposed.io, true);
  assert.equal(before.signature.io, true);
  assert.equal(before.signature.cpu, true);
  const [simultaneous] = buildBins(sends, ticks([3, 4]), start, [], 10);
  assert.equal(simultaneous.exposed.io, true);
  assert.equal(simultaneous.signature.io, false);
  assert.equal(simultaneous.signature.cpu, false);
});

test('queueing requires blockers within slow request lifetimes and the checkpoint phase must contain onset', () => {
  const checkpoint = {start: start + 1000, writeStart: start + 1500, writeEnd: start + 8000,
    syncStart: start + 8100, syncEnd: start + 8200, end: start + 8300};
  const rows = ticks([], [4, 5]).map(t => ({...t, checkpoint: t.at >= checkpoint.writeStart && t.at < checkpoint.writeEnd ? 'write' as const : false as const}));
  const [matched] = buildBins(sends, rows, start, [checkpoint], 10);
  assert.equal(matched.signature.queueing, true);
  assert.equal(matched.signature.checkpoint, true);
  assert.equal(buildBins(sends, ticks([], [0, 1]), start, [], 10)[0].signature.queueing, false);
  assert.equal(buildBins(sends, rows, start, [{...checkpoint, writeStart: start + 4000}], 10)[0].signature.checkpoint, false);
});

test('discard bins with less than nine adjacent readings or one thousand requests', () => {
  assert.equal(buildBins(sends, ticks([]).slice(0, 10), start, [], 10).length, 0);
  assert.equal(buildBins(sends.slice(0, 999), ticks([]), start, [], 10).length, 0);
});
