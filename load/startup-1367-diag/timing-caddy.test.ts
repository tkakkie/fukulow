import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkCaddyfile, parseCaddyLog } from './timing-caddy.ts';

test('offline Caddyfile check rejects changes that could widen either header collection', () => {
  const production = readFileSync(new URL('../../deploy/Caddyfile', import.meta.url), 'utf8');
  const diagnostic = readFileSync(new URL('./Caddyfile', import.meta.url), 'utf8');
  checkCaddyfile(diagnostic, production);
  for (const changed of [
    diagnostic.replace('request delete', 'request>headers>Cookie delete'),
    diagnostic.replace('resp_headers delete', 'resp_headers>Set-Cookie delete'),
    diagnostic.replace('X-Fukulow-Request-Id}', 'Set-Cookie}'),
    diagnostic.replace('log_append server_timing', 'log_append cookie {http.request.header.Cookie}\nlog_append server_timing'),
  ]) {
    assert.notEqual(changed, diagnostic);
    assert.throws(() => checkCaddyfile(changed, production), /access-log allow-list/);
  }
});

test('Caddy log intake rejects extra fields and never carries over raw headers', () => {
  const row = { request_id: 'abcdef00-0000-4000-8000-000000000001',
    server_timing: 'app;dur=10.125, pool;dur=0.2;desc="3", hold;dur=8',
    status: 200, size: 50, duration: 18, upstream_latency_ms: 11, upstream_duration_ms: 15 };
  const extra = [{ request: { headers: { Cookie: 'hidden' } } }, { resp_headers: { 'X-Other': 'hidden' } },
    { body: 'hidden' }, { password: 'hidden' }, { arbitraryNumeric: 123 }];
  const lines = [row, ...extra.map((fields) => ({ ...row, ...fields }))].map((line) => JSON.stringify(line));
  const decoded = parseCaddyLog([...lines, '{truncated', ''].join('\n'));
  assert.equal(decoded.invalidLines, extra.length + 1);
  assert.deepEqual(decoded.records, [{
    requestId: row.request_id, timing: { app: { appMs: 10.125, poolWaitMs: 0.2, checkouts: 3, holdMs: 8 },
      duration: 18, status: 200, size: 50, latency: 11, upstream: 15 },
  }]);
});
