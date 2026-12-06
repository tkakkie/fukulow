import assert from 'node:assert/strict';
import { test } from 'node:test';
import { schedule } from './browser-matrix.ts';
import { newPairState, visitPair } from './browser-pairs.ts';
import { browserMarkdown, browserReport, sumUnion } from './browser-report.ts';
import { label } from './plan.ts';

test('report classifies full and partial output with explicit unmeasured phases', async () => {
  const pairs = schedule();
  const state = newPairState();
  await visitPair(pairs[0], state, new AbortController().signal, async () =>
    ({ reads: [], hops: [], failures: ['invalid'] }), () => {});
  const data = browserReport(pairs, state, 'test-stop');
  const md = browserMarkdown(data);
  assert.equal(data.label, label);
  assert.ok(md.split('\n')[0].includes(label));
  assert.equal(data.missing.length, pairs.length - 1);
  assert.equal(data.rows[0].cells.A.attempted, 1);
  assert.equal(data.rows[0].cells.A.valid, 0);
  assert.match(md, /Caddy → app connection.*unmeasured/);
  assert.doesNotMatch(md, /\b(?:verdict|NOT MET|PASS)\b/);
  const primary = browserReport(pairs, state, 'test-stop', 'primary');
  assert.ok(primary.rows.every(row => row.phase === 'primary'));
  assert.equal(primary.label, label);
});

test('interval union excludes gaps and counts overlap once', () => {
  assert.deepEqual(sumUnion([[4, 5], [0, 6], [3, 8], [12, 13]]), { sum: 13, union: 9, overlap: 4 });
  assert.deepEqual(sumUnion([]), { sum: null, union: null, overlap: null });
});
