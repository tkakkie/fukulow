import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Timing } from './browser-artifact.ts';
import { schedule } from './browser-matrix.ts';
import { newPairState, visitPair } from './browser-pairs.ts';
import { initialReads, type ReadName } from './browser-reads.ts';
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

function measuredRead(name: ReadName, path: string, dispatch: number, duration: number, reused: boolean): Timing {
  const assigned = dispatch + 2;
  const end = dispatch + duration;
  const headersAt = end - 2;
  return {
    name, start: dispatch - 2, headers: headersAt + 1, end: end + 2,
    bytes: 100, encoding: 'br', status: 200, shape: true, protocol: 'h2',
    hop: {
      path, method: 'GET', stage: 'capture', incomingId: 1, streamId: 1, protocol: 'h2',
      arrival: dispatch - 1, dispatch, assigned, tcp: reused ? null : assigned + 1, tls: reused ? null : assigned + 3,
      headersAt, firstData: headersAt + 1, end, registeredMs: duration + 1, downstreamHeaders: headersAt,
      finish: end + 1, close: end + 1, socketId: 1, reused, upstreamProtocol: 'http/1.1', alpn: null,
      status: 200, requestBytes: 0, upstreamBytes: 100, downstreamBytes: 100, writeWaits: [],
      requestHeaders: {}, responseHeaders: {}, synthetic: false, aborted: false,
    },
  };
}

test('populated report decomposes initial Organization reads and detects drift against the bridge', async () => {
  const pairs = schedule();
  const state = newPairState();
  const signal = new AbortController().signal;
  const startupTimes = { 'opening-full': [16, 32], matched: [8, 20], 'late-full': [19, 38], 'late-matched': [8, 23] };
  for (const [row, [a, aprime]] of Object.entries(startupTimes)) {
    const pair = pairs.find(pair => pair.row.id === row && !pair.warmup);
    assert.ok(pair);
    await visitPair(pair, state, signal, async arm => {
      const spans = {
        account: [0, 100, true], me: [2, 8, true], startup: [6, a, false],
        L: [6, 10, false], T: [12, aprime - 10, true],
      } as const;
      const reads = initialReads(arm, 'channel').map(({ name, path }) => {
        const [dispatch, duration, reused] = spans[name];
        return measuredRead(name, path, dispatch, duration, reused);
      });
      return { reads, hops: reads.flatMap(read => read.hop ?? []), failures: [] };
    }, () => {});
  }
  const data = browserReport(pairs, state, 'complete');
  const opening = data.rows.find(row => row.id === 'opening-full');
  assert.ok(opening);
  assert.equal(opening.paired, 1);
  const fields = ['proxySum', 'proxyUnion', 'registeredProxySum', 'queues', 'connection', 'body', 'residual'] as const;
  const medians = (cell: typeof opening.cells.A) => fields.map(field => cell.metrics[field].p50);
  assert.deepEqual(medians(opening.cells.A), [24, 20, 26, 4, 3, 4, 13]);
  assert.deepEqual(medians(opening.cells.Aprime), [40, 32, 43, 6, 3, 6, 25]);
  for (const { metrics } of Object.values(opening.cells)) {
    const { proxySum, queues, connection, body, residual } = metrics;
    assert.equal(queues.p50! + connection.p50! + body.p50! + residual.p50!, proxySum.p50);
  }
  assert.deepEqual(data.bridge?.changes.proxySum, { A: 8, Aprime: 12, pairedDelta: 4 });
  assert.equal(data.bridge?.ordinalPaired.proxySum.Aprime.p50, 12);
  assert.deepEqual(data.drift.map(({ next, shift, comparableToBridge }) => [next, shift, comparableToBridge]), [
    ['late-full', { A: 3, Aprime: 6, pairedDelta: 3 }, ['Aprime', 'pairedDelta']],
    ['late-matched', { A: 0, Aprime: 3, pairedDelta: 3 }, ['pairedDelta']],
  ]);
});
