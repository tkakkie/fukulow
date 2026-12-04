import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordO5Point, type OfferedRound } from './dms-o5-evidence.ts';

const from = 1000;
const to = 2000;
const at = 1500;

function fixture() {
  const rounds = new Map<string, OfferedRound>();
  return {
    rounds,
    record(lane: string, value = at, member = '7', retained = '0') {
      recordO5Point(rounds, { value, tags: { member, retained, lane } }, from, to);
    },
  };
}

const unsafeInteger = String(Number.MAX_SAFE_INTEGER + 1);
for (const [field, value, member, retained] of [
  ['at', at + 0.5, '7', '0'],
  ['member syntax', at, '7.0', '0'],
  ['member range', at, unsafeInteger, '0'],
  ['retained syntax', at, '7', '-1'],
  ['retained range', at, '7', unsafeInteger],
] as const) {
  test(`rejects malformed O5 ${field}`, () => {
    const { record } = fixture();
    assert.throws(() => record('due', value, member, retained), /Malformed O5 Member\/start evidence/);
  });
}

test('rejects a duplicate O5 due marker', () => {
  const { record } = fixture();
  record('due');
  assert.throws(() => record('due'), /Duplicate O5 due marker for Member 7/);
});

test('rejects an O5 lane without a due marker', () => {
  const { record } = fixture();
  assert.throws(() => record('recovery'), /Unmatched O5 lane evidence for Member 7/);
});

test('rejects an O5 lane with a retained count different from its due marker', () => {
  const { record } = fixture();
  record('due');
  assert.throws(() => record('recovery', at, '7', '1'), /Unmatched O5 lane evidence for Member 7/);
});

test('rejects O5 recovery exhaustion with retained DMs', () => {
  const { record } = fixture();
  record('due', at, '7', '1');
  record('recovery', at, '7', '1');
  assert.throws(() => record('recovery-exhausted', at, '7', '1'), /Malformed O5 recovery exhaustion for Member 7/);
});

test('rejects duplicate O5 recovery exhaustion', () => {
  const { record } = fixture();
  record('due');
  record('recovery');
  record('recovery-exhausted');
  assert.throws(() => record('recovery-exhausted'), /Malformed O5 recovery exhaustion for Member 7/);
});

for (const priorRecoveryLanes of [0, 2]) {
  test(`rejects O5 recovery exhaustion after ${priorRecoveryLanes} recovery lanes`, () => {
    const { record } = fixture();
    record('due');
    record('delta');
    for (let i = 0; i < priorRecoveryLanes; i++) record('recovery');
    assert.throws(() => record('recovery-exhausted'), /Malformed O5 recovery exhaustion for Member 7/);
  });
}

test('records an O5 due marker, its lanes, and recovery exhaustion', () => {
  const { rounds, record } = fixture();
  record('due');
  record('delta');
  record('recovery');
  record('recovery-exhausted');
  assert.deepEqual([...rounds.values()], [
    { member: 7, retained: 0, at, lanes: ['delta', 'recovery'], recoveryExhausted: true },
  ]);
});

test('ignores a legacy O5 start lane', () => {
  const { rounds, record } = fixture();
  record('start');
  assert.equal(rounds.size, 0);
});

test('ignores O5 points outside the measurement window', () => {
  const { rounds, record } = fixture();
  record('due', from - 1);
  record('due', to);
  assert.equal(rounds.size, 0);
});
