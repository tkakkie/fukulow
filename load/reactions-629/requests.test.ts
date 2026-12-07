import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeRequests, type RequestOutcome } from './requests.ts';

const positions = [{ seq: 11, hydrated: true }, { seq: 12, hydrated: true }];
const rest = {
  surface: 'rest-50', transportError: false, afterSeq: 10, status: 200, positions, requested: 50, throughSeq: 12,
} as const satisfies RequestOutcome;
const websocket = {
  surface: 'websocket', transportError: false, afterSeq: 10, positions, caughtUpSeq: 12, expectedDepth: 2,
} as const satisfies RequestOutcome;

const refill = {
  surface: 'shared-refill', transportError: false, afterSeq: 10, positions, requested: 50, throughSeq: 12, sqlSucceeded: true,
} as const satisfies RequestOutcome;

test('a short REST tail, exact WebSocket catch-up and full SQL refill are complete', () => {
  assert.deepEqual(judgeRequests([rest, websocket, refill]), { status: 'PASS', incomplete: [] });
});

test('successful REST and shared-refill pages reject regressed cursors but allow an empty tail', () => {
  const pages = [rest, { ...rest, surface: 'rest-200', requested: 200 }, refill] as const;
  const emptyTails = pages.map(page => ({ ...page, positions: [], throughSeq: page.afterSeq }));
  const regressed = emptyTails.map(page => ({ ...page, throughSeq: page.afterSeq - 1 }));
  assert.deepEqual(judgeRequests([...emptyTails, ...regressed]), { status: 'INVALID', incomplete: [3, 4, 5] });
});

test('any unsuccessful, short, missing, unhydrated or nonconsecutive request invalidates the cell', () => {
  const bad = [
    { ...rest, transportError: true },
    { ...rest, status: 500 },
    { ...rest, status: 206 },
    { ...rest, throughSeq: 13 },
    { ...rest, positions: [] },
    { ...rest, positions: [positions[1], positions[0]] },
    { ...rest, positions: [positions[0], { ...positions[1], hydrated: false }] },
    { ...refill, sqlSucceeded: false },
    { ...websocket, caughtUpSeq: null },
    { ...websocket, caughtUpSeq: 13 },
    { ...websocket, caughtUpSeq: 11 },
    { ...websocket, positions: [positions[0], positions[1], { seq: 13, hydrated: true }] },
  ];
  assert.deepEqual(judgeRequests([rest, ...bad]), { status: 'INVALID', incomplete: bad.map((_, index) => index + 1) });
});
