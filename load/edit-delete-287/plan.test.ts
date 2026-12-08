import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bodies } from './bodies.ts';
import { fixedSlots, g12, g3, g4a, g4b, operations, s6, schedule, targets, writeArms, type Slot } from './plan.ts';

function terms(body: string, length: number) {
  const chars = [...body.normalize('NFKC').toLowerCase()];
  return new Set(Array.from({length: chars.length - length + 1}, (_, i) => chars.slice(i, i + length).join('')));
}

test('each Edit replaces every old 2-gram and 3-gram, including the expansion pass', () => {
  for (const kind of ['typical', 'maximum', 'expansion'] as const) {
    const pair = bodies(kind);
    const length = kind === 'typical' ? 60 : 4000;
    assert.deepEqual(pair.map(body => [...body].length), [length, length]);
    assert.notEqual(...pair);
    for (const n of [2, 3]) {
      const old = terms(pair[0], n), replacement = terms(pair[1], n);
      assert.ok([...old].every(term => !replacement.has(term)));
      if (kind === 'maximum') assert.deepEqual([old.size, replacement.size], [length - n + 1, length - n + 1]);
    }
  }
  assert.deepEqual(bodies('expansion'), ['\uFDFA'.repeat(4000), '\u33AF'.repeat(4000)]);
  assert.equal([...bodies('expansion')[0].normalize('NFKC')].length, 72_000);
});

function maximumCount(slots: readonly Slot[]) {
  const counts = new Map<number, number>();
  for (const {member} of slots) counts.set(member, (counts.get(member) ?? 0) + 1);
  return Math.max(...counts.values());
}

function assertS6(slots: readonly Slot[]) {
  const balances = new Map<number, {atMs: number; tokens: number}>();
  for (const {member, atMs} of slots) {
    const last = balances.get(member) ?? {atMs, tokens: s6.initial};
    const tokens = Math.min(s6.initial, last.tokens + (atMs - last.atMs) * s6.refillPerSecond / 1000);
    assert.ok(tokens >= 1, `Member ${member} exhausted S6 at ${atMs} ms`);
    balances.set(member, {atMs, tokens: tokens - 1});
  }
}

test('G1/G2 deal round-robin and leave S6 at 0.25/s and 0.05/s', () => {
  for (const [p, expected] of [[g12.typical, 0.25], [g12.maximum, 0.05]] as const) {
    for (const operation of operations) {
      const duration = p.count / p.rate;
      const slots = fixedSlots([{...p, operation, firstMember: 0}], 0, duration);
      assert.equal(slots.length, 1000);
      assert.deepEqual(slots.slice(0, 40).map(slot => slot.member), Array.from({length: 40}, (_, i) => i % 20));
      assert.equal(maximumCount(slots) / duration, expected);
      assertS6(slots);
    }
  }
});

test('G3 deals warm-up and measured traffic across disjoint S6 cohorts', () => {
  const slots = fixedSlots([...g3.sends, ...g3.mutations], g3.warmupSeconds, g3.measuredSeconds, g3.tailSeconds);
  const measured = slots.filter(slot => slot.measured);
  const from = g3.warmupSeconds * 1000, to = from + g3.measuredSeconds * 1000;
  assert.deepEqual(operations.map(op => measured.filter(row => row.operation === op).length), [30000, 1500, 600]);
  assert.deepEqual(operations.map(op => slots.filter(row => row.atMs < from && row.operation === op).length), [12000, 600, 240]);
  assert.ok(slots.every(row => row.measured === (row.atMs >= from && row.atMs < to)));
  const tail = slots.filter(row => row.atMs >= to);
  assert.equal(tail[0].atMs, to);
  assert.deepEqual(operations.map(op => tail.filter(row => row.operation === op).length), [300, 15, 6]);
  assert.equal(maximumCount(measured.filter(s => s.member < 300)) / g3.measuredSeconds, 1 / 3);
  assert.ok(1 / 3 <= 0.34);
  assert.equal(maximumCount(measured.filter(s => s.member >= 300)) / g3.measuredSeconds, 0.14);
  assert.ok(slots.every(row => (row.operation === 'send') === (row.member < 300)));
  assertS6(slots);
});

test('G4a is safe even with no refill and G4b stays at 0.03/s', () => {
  assert.equal(g4a.count / g4a.members, 2);
  for (const operation of operations) {
    const burst: Slot[] = Array.from({length: g4a.count}, (_, i) => ({operation, member: i % g4a.members, atMs: 0, measured: true}));
    assertS6(burst);
  }
  const slots = fixedSlots(g4b.lanes, g4b.warmupSeconds, g4b.measuredSeconds);
  const measured = slots.filter(slot => slot.measured);
  assert.deepEqual(operations.map(op => measured.filter(row => row.operation === op).length), [450, 1800, 450]);
  assert.deepEqual(operations.map(op => slots.filter(row => !row.measured && row.operation === op).length), [150, 600, 150]);
  assert.equal(maximumCount(measured) / g4b.measuredSeconds, 0.03);
  assertS6(slots);
});

test('targets are scoped to one Member and Channel and can only be taken once', () => {
  const source = [{id: 'first', member: 1, channel: 2, version: 1}, {id: 'second', member: 1, channel: 2, version: 2},
    {id: 'third', member: 2, channel: 2, version: 3}];
  assert.throws(() => targets([...source, {...source[0], member: 2}]), /Repeated fixture Message/);
  const take = targets(source);
  assert.throws(() => take(1, 3), /No unused target/);
  assert.deepEqual(new Set([take(1, 2).id, take(1, 2).id]), new Set(['first', 'second']));
  assert.throws(() => take(1, 2), /No unused target/);
  assert.equal(take(2, 2).id, 'third');
});

test('all five rounds are retained and the arm orders rotate', () => {
  const formal = schedule('formal');
  assert.deepEqual(formal.map(row => row.round), [1, 2, 3, 4, 5]);
  assert.deepEqual(formal.map(row => row.writes.join(',')), [
    'send,edit,delete', 'edit,delete,send', 'delete,send,edit', 'send,edit,delete', 'edit,delete,send']);
  assert.deepEqual(formal.map(row => row.sendImpact[0]), ['send-only', 'mixed', 'send-only', 'mixed', 'send-only']);
  assert.deepEqual(formal.map(row => row.replay), formal.map(row => row.sendImpact));
  assert.deepEqual(schedule('rehearsal'), formal.slice(0, 1));
  for (const {writes} of formal) {
    assert.deepEqual(writeArms(writes).map(arm => arm.block),
      [...writes.map(op => `G1-${op}`), ...writes.map(op => `G2-${op}`)]);
  }
});
