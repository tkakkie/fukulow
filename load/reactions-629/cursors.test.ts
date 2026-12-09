import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, partC, replayPosition } from '../slice5/config.ts';
import { cursorDepth } from './cursors.ts';

test('cell a keeps #515 Part C cursor positions expressed as depth', () => {
  for (const { messages } of fixture.replayChannels) {
    for (const range of ['recent', 'deep'] as const) {
      for (const iteration of [0, partC.warmups, partC.warmups + partC.requests - 1]) {
        const after = replayPosition(messages, partC.recentWindow, partC.limit, range, 3, iteration);
        assert.equal(cursorDepth('a', 'rest-50', messages, range, 3, iteration), messages - after);
        assert.equal(cursorDepth('a', 'rest-200', messages, range, 3, iteration), messages - after);
      }
    }
    assert.equal(cursorDepth('a', 'websocket', messages, 'deep', 0, 25), 50);
  }
});

test('expanded cursors stay within the overlay and the deleted fixture has a 50-position tail', () => {
  for (const cell of ['b', 'c', 'd', 'e'] as const) {
    assert.equal(cursorDepth(cell, 'rest-200', 100_000, 'recent', 3, 249), 200);
    assert.equal(cursorDepth(cell, 'websocket', 100_000, 'recent', 3, 249), 50);
  }
  assert.equal(cursorDepth('f', 'rest-200', 100_000, 'recent', 3, 249), 50);
});
