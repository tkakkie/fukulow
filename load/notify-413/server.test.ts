import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from './evidence.ts';
import { accessLogs, statementDelta } from './server.ts';
import { routeStatements } from './statement-attribution.ts';

test('joins access logs to the matching browser reads and retains gated counts', () => {
  const pages: Page[] = [{ id: 'm', channels: ['c'], notices: [], widths: [], batches: [],
    reads: [{ id: '0-1', status: 200, at: 1000, end: 1010, gated: 4 },
      { id: '0-2', status: 429, at: 1000, end: 1010, channel: 'c' }] }];
  const log = (id: string, uri: string, status: number) => JSON.stringify({ logger: 'http.log.access.log0',
    ts: 1.01, duration: .01, status, request: { method: 'GET', uri, headers: { 'X-Notify413-Read': [id] } } });
  const raw = [log('0-1', '/api/v1/me', 200), log('0-2', '/api/v1/orgs/o/channels/c/events?after_seq=0', 429)].join('\n');
  const joined = accessLogs(raw, pages, 1000);
  assert.deepEqual(joined.problems, []);
  assert.equal(joined.access[0].gated, 4);
  assert.equal(joined.access[1].status, 429);
  assert.equal(joined.access[0].ms, 10);
  assert.ok(accessLogs(raw.split('\n')[0], pages, 1000).problems.length);
  assert.ok(accessLogs(raw + '\n' + raw, pages, 1000).problems.length);
});

test('reports endpoint-specific statement deltas and detects counter resets', () => {
  const identity = { queryid: '1', query: 'SELECT email FROM accounts WHERE id = $1', calls: 8, total_exec_time: 4 };
  const page = { queryid: '2', query: 'WITH candidates AS (SELECT * FROM channel_log WHERE true AND access.visible)', calls: 2, total_exec_time: 3 };
  const before = { reset: 'start', dealloc: 0, statements: [{ ...identity, calls: 4, total_exec_time: 2 }] };
  const after = { ...before, statements: [identity, page] };
  assert.deepEqual(routeStatements(statementDelta(before, after)), {
    me: { calls: 4, executionMs: 2 }, 'events/replay': { calls: 2, executionMs: 3 }, 'shared or other': { calls: 0, executionMs: 0 },
  });
  assert.throws(() => statementDelta(before, { ...after, reset: 'later' }), /reset/);
});
