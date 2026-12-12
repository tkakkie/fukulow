import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBins } from './residual-bins.ts';
import { phaseAt, type Tick } from './residual-signals.ts';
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

test('vacuum signature is false without confirmed vacuum exposure', () => {
  const [unexposed] = buildBins(sends, ticks([]), start, [], 10);
  assert.equal(unexposed.exposed.vacuum, false);
  assert.equal(unexposed.signature.vacuum, false);

  const rows = ticks([]);
  rows[3].vacuum = true;
  const [ambiguous] = buildBins(sends, rows, start, [], 10);
  assert.equal(ambiguous.exposed.vacuum, null);
  assert.equal(ambiguous.signature.vacuum, false);
});

test('vacuum signature is true with confirmed vacuum exposure', () => {
  const rows = ticks([]);
  rows[3].vacuum = true;
  rows[4].vacuum = true;
  const [bin] = buildBins(sends, rows, start, [], 10);
  assert.equal(bin.exposed.vacuum, true);
  assert.equal(bin.signature.vacuum, true);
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

test('blockers in the next bin cannot supply overlap for timed-out Sends in this bin', () => {
  const nextBinBlockers = ticks([], [0, 1]).slice(2, 4).map(t =>
    ({...t, at: t.at + 10_000, pgAt: t.pgAt + 10_000, target: t.target + 10_000}));
  const [bin] = buildBins(sends, [...ticks([], [0, 1]), ...nextBinBlockers], start, [], 20);
  assert.equal(bin.exposed.queueing, true);
  assert.equal(bin.signature.queueing, false);
});

test('one checkpoint observation across a bin edge makes exposure ambiguous', () => {
  const checkpoint = {start: start - 500, writeStart: start - 498, writeEnd: start - 20,
    syncStart: start - 16, syncEnd: start - 2, end: start};
  const rows = ticks([]).map(t => {
    const pgAt = t.at - 50;
    return {...t, pgAt, checkpoint: phaseAt([checkpoint], pgAt)};
  });
  assert.equal(buildBins(sends, rows, start, [checkpoint], 10)[0].exposed.checkpoint, null);
});

test('the full slowdown cohort fits inside one checkpoint phase', () => {
  const first = {start: start + 1000, writeStart: start + 1002, writeEnd: start + 3496,
    syncStart: start + 3498, syncEnd: start + 3498, end: start + 3500};
  const second = {start: start + 3500, writeStart: start + 3502, writeEnd: start + 8000,
    syncStart: start + 8100, syncEnd: start + 8200, end: start + 8300};
  const binFor = (checkpoints: typeof first[]) => buildBins(sends,
    ticks([]).map(t => ({...t, checkpoint: phaseAt(checkpoints, t.pgAt)})), start, checkpoints, 10)[0];
  const split = binFor([first, second]);
  assert.equal(split.exposed.checkpoint, 'write');
  assert.equal(split.signature.checkpoint, false);
  assert.equal(binFor([{...second, start: first.start, writeStart: first.writeStart, writeEnd: start + 4000}])
    .signature.checkpoint, true);
});

test('discard bins with less than nine adjacent readings or one thousand requests', () => {
  assert.equal(buildBins(sends, ticks([]).slice(0, 10), start, [], 10).length, 0);
  assert.equal(buildBins(sends.slice(0, 999), ticks([]), start, [], 10).length, 0);
});

test('bin eligibility requires nine consecutive scheduled targets despite observation jitter', () => {
  const rows = ticks([]).slice(2).map((t, i) => ({...t, at: t.at + i * 5}));
  assert.equal(buildBins(sends, rows.slice(1), start, [], 10).length, 1);
  assert.equal(buildBins(sends, rows.filter((_, i) => i !== 4), start, [], 10).length, 0);
});
