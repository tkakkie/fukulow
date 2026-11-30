import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkClient, type ClientResult } from './client.ts';

function resultWithIterations(iterations: number): ClientResult {
  const attempts = Array.from({ length: iterations }, (_, iteration) => {
    const key = `12345678-1234-1234-1234-${String(iteration).padStart(12, '0')}`;
    return { iteration, key, status: 201, elapsedMs: 1, startedMs: iteration, id: key, responseKey: key };
  });
  return { iterations, attempts, dropped: 0 };
}

test('constant-arrival-rate counts accept the rounded 95% floor through expected plus one', () => {
  const expected = 101;
  for (const count of [96, 101, 102]) checkClient(resultWithIterations(count), expected);
  for (const count of [95, 103]) {
    assert.throws(() => checkClient(resultWithIterations(count), expected), /counts differ/);
  }
});

test('an extra iteration still requires zero drops, a complete log and HTTP 201', () => {
  const result = resultWithIterations(2);
  assert.throws(() => checkClient({ ...result, dropped: 1 }, 1), /counts differ/);
  assert.throws(() => checkClient({ ...result, attempts: result.attempts.slice(0, 1) }, 1), /counts differ/);
  result.attempts[1].status = 200;
  assert.throws(() => checkClient(result, 1), /1 k6 sends failed/);
});
