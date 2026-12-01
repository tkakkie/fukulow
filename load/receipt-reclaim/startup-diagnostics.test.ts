import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeStartupDiagnostics } from './startup-diagnostics.ts';

test('startup diagnostic merging keeps maximum per-poll counts in first-seen order', () => {
  const polls = [
    ['cumulative', 'transient'],
    ['cumulative', 'new', 'cumulative'],
    ['new', 'cumulative', 'cumulative'],
    ['cumulative'],
  ];
  const merged = polls.reduce<string[]>(mergeStartupDiagnostics, []);
  assert.deepEqual(merged, ['cumulative', 'transient', 'new', 'cumulative']);
});
