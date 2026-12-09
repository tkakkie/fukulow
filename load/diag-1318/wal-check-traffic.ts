import assert from 'node:assert/strict';
import { count } from './counters.ts';
import { walTimeoutCode, walTransportCodes } from './wal-send-outcome.ts';

const transportCodes = new Set(walTransportCodes.map(String));

export function parseWalTraffic(stdout: string, planned: number) {
  const prefix = 'WAL_CHECK_RESULT ';
  const lines = stdout.split('\n').filter(line => line.startsWith(prefix));
  assert.equal(lines.length, 1, 'missing or duplicate WAL check k6 result');
  const row = JSON.parse(lines[0].slice(prefix.length));
  const attempted = count(row.attempted, 'attempts'), dropped = count(row.dropped, 'k6 drops');
  assert.equal(attempted + dropped, planned, 'WAL check attempts and drops do not match planned Sends');
  const accepted = count(row.accepted, 'ACKs'), acceptedInWindow = count(row.acceptedInWindow, 'in-window ACKs');
  assert.ok(acceptedInWindow <= accepted && row.ackCount === accepted, 'incomplete ACK measurements');
  assert.equal(count(row.unexpected, 'unexpected outcomes'), 0, 'unexpected HTTP status or invalid k6 transport outcome');
  const refusals = {429: count(row.http429, 'HTTP 429'), 500: count(row.http500, 'HTTP 500'), 503: count(row.http503, 'HTTP 503')};
  const refused = Object.values(refusals).reduce((a, b) => a + b, 0);
  const raw = row.transportByCode;
  assert.ok(raw && typeof raw === 'object' && !Array.isArray(raw), 'missing or invalid transport counts by k6 error code');
  const transportByCode = Object.fromEntries(Object.entries(raw).map(([code, value]) => {
    assert.ok(transportCodes.has(code), `unexpected k6 transport error code ${code}`);
    return [code, count(value, `k6 transport count for ${code}`)];
  }));
  const transportFailures = count(Object.values(transportByCode).reduce((sum, value) => sum + value, 0), 'transport failures');
  const timeouts = transportByCode[walTimeoutCode] ?? 0, iterations = count(row.iterations, 'k6 completed iterations');
  assert.equal(accepted + refused + transportFailures, iterations, 'WAL check completed iterations and recorded outcomes differ');
  assert.ok(iterations <= attempted, 'WAL check completed iterations exceed attempts');
  const interrupted = attempted - iterations, unfinished = transportFailures + interrupted;
  const {p50, p95, p99} = row;
  assert.ok(accepted === 0
    ? [p50, p95, p99].every(ms => ms === null)
    : [p50, p95, p99].every(ms => Number.isFinite(ms) && ms >= 0) && p50 <= p95 && p95 <= p99,
  'unreadable ACK quantiles');
  return {planned, attempted, accepted, acceptedInWindow, refused, refusals, dropped, unfinished, timeouts, interrupted,
    transportFailures, transportByCode,
    p50: p50 as number | null, p95: p95 as number | null, p99: p99 as number | null};
}
