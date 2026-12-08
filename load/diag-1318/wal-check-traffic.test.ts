import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTraffic } from './traffic.ts';
import { parseWalTraffic } from './wal-check-traffic.ts';

const failedPreflight = {
  attempted: 69992, accepted: 18624, acceptedInWindow: 18534, iterations: 69991, dropped: 5009, ackCount: 18624,
  p50: 4163, p95: 8810.849999999999, p99: 9737.77,
};
const overloaded = {...failedPreflight, dropped: 5008, http429: 22, http500: 177, http503: 1, timeouts: 51167, unexpected: 0};
const parse = (metrics = overloaded) => parseWalTraffic('WAL_CHECK_RESULT ' + JSON.stringify(metrics), 75000);

test('failed preflight Send output remains INVALID on the Stage W parser', () => {
  assert.throws(() => parseTraffic('Request Failed\nSTAGE_W_RESULT ' + JSON.stringify(failedPreflight), 75000),
    /unsettled Send iterations[\s\S]+69991 !== 69992/);
});

test('WAL check reconciles overload with refusals, timeouts, drops and interrupted Sends', () => {
  const row = parse();
  assert.equal(row.refused, 200);
  assert.equal(row.interrupted, 1);
  assert.equal(row.unfinished, 51168);
  assert.equal(row.accepted + row.refused + row.unfinished + row.dropped, row.planned);
  assert.equal(row.p95, failedPreflight.p95);
});

test('WAL check rejects missing inputs, an extra arrival, and impossible outcome totals', () => {
  assert.throws(() => parseWalTraffic('', 75000), /missing or duplicate/);
  assert.throws(() => parseWalTraffic('WAL_CHECK_RESULT {}\nWAL_CHECK_RESULT {}', 75000), /missing or duplicate/);
  assert.throws(() => parse({...overloaded, dropped: 5009}), /do not match planned/);
  assert.throws(() => parse({...overloaded, dropped: 5007}), /do not match planned/);
  assert.throws(() => parse({...overloaded, http429: -1}), /invalid HTTP 429/);
  assert.throws(() => parse({...overloaded, timeouts: 51168}), /recorded outcomes differ/);
  assert.throws(() => parse({...overloaded, timeouts: 51169, iterations: 69993}), /exceed attempts/);
  assert.throws(() => parse({...overloaded, unexpected: 1}), /non-timeout transport/);
  const missing = {...overloaded};
  Reflect.deleteProperty(missing, 'http503');
  assert.throws(() => parse(missing), /invalid HTTP 503/);
  assert.throws(() => parse({...overloaded, acceptedInWindow: 18625}), /incomplete ACK/);
});

test('zero ACKs can be valid overload and must report null latency quantiles', () => {
  const row = {attempted: 0, accepted: 0, acceptedInWindow: 0, iterations: 0, dropped: 75000, ackCount: 0,
    http429: 0, http500: 0, http503: 0, timeouts: 0, unexpected: 0};
  const result = parseWalTraffic('WAL_CHECK_RESULT ' + JSON.stringify({...row, p50: null, p95: null, p99: null}), 75000);
  assert.equal(result.p95, null);
  assert.throws(() => parseWalTraffic('WAL_CHECK_RESULT ' + JSON.stringify(row), 75000), /unreadable ACK quantiles/);
});
