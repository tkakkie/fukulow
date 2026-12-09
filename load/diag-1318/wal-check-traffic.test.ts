import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTraffic } from './traffic.ts';
import { parseWalTraffic } from './wal-check-traffic.ts';
import { walSendOutcome } from './wal-send-outcome.ts';

const failedPreflight = {
  attempted: 69992, accepted: 18624, acceptedInWindow: 18534, iterations: 69991, dropped: 5009, ackCount: 18624,
  p50: 4163, p95: 8810.849999999999, p99: 9737.77,
};
const overloaded = {...failedPreflight, dropped: 5008, http429: 22, http500: 177, http503: 1,
  transportByCode: {1050: 51167}, unexpected: 0};
const parse = (metrics: unknown = overloaded) => parseWalTraffic('WAL_CHECK_RESULT ' + JSON.stringify(metrics), 75000);

test('failed preflight Send output remains INVALID on the Stage W parser', () => {
  assert.throws(() => parseTraffic('Request Failed\nSTAGE_W_RESULT ' + JSON.stringify(failedPreflight), 75000),
    /unsettled Send iterations[\s\S]+69991 !== 69992/);
});

test('WAL check reconciles overload with refusals, timeouts, drops and interrupted Sends', () => {
  const row = parse();
  assert.equal(row.refused, 200);
  assert.equal(row.interrupted, 1);
  assert.equal(row.timeouts, 51167);
  assert.equal(row.unfinished, 51168);
  assert.equal(row.accepted + row.refused + row.unfinished + row.dropped, row.planned);
  assert.equal(row.p95, failedPreflight.p95);
});

test('WAL check reconciles the failed cell with a simulated breakdown of its 69 transport failures', () => {
  const transportByCode = {1050: 37243, 1212: 19, 1220: 50};
  const row = parse({...overloaded, attempted: 69768, iterations: 69768, dropped: 5232,
    accepted: 17583, acceptedInWindow: 17583, ackCount: 17583, http429: 0, http500: 14, http503: 14859,
    transportByCode});
  assert.deepEqual(row.transportByCode, transportByCode);
  assert.equal(row.transportFailures, 37312);
  assert.equal(row.timeouts, 37243);
  assert.equal(row.interrupted, 0);
  assert.equal(row.accepted + row.refused + row.unfinished + row.dropped, row.planned);
});

test('WAL check rejects missing inputs, an extra arrival, and impossible outcome totals', () => {
  assert.throws(() => parseWalTraffic('', 75000), /missing or duplicate/);
  assert.throws(() => parseWalTraffic('WAL_CHECK_RESULT {}\nWAL_CHECK_RESULT {}', 75000), /missing or duplicate/);
  assert.throws(() => parse({...overloaded, dropped: 5009}), /do not match planned/);
  assert.throws(() => parse({...overloaded, dropped: 5007}), /do not match planned/);
  assert.throws(() => parse({...overloaded, http429: -1}), /invalid HTTP 429/);
  assert.throws(() => parse({...overloaded, transportByCode: {1050: 51167, 1220: 1}}), /recorded outcomes differ/);
  assert.throws(() => parse({...overloaded, transportByCode: {1050: 51166}}), /recorded outcomes differ/);
  assert.throws(() => parse({...overloaded, transportByCode: {1050: 51168, 1212: 1}, iterations: 69993}), /exceed attempts/);
  assert.throws(() => parse({...overloaded, unexpected: 1}), /unexpected HTTP status or invalid k6 transport/);
  const missing = {...overloaded};
  Reflect.deleteProperty(missing, 'http503');
  assert.throws(() => parse(missing), /invalid HTTP 503/);
  assert.throws(() => parse({...overloaded, acceptedInWindow: 18625}), /incomplete ACK/);
});

test('WAL check rejects transport breakdowns with missing, malformed or unknown data', () => {
  for (const transportByCode of [undefined, null, [], 1]) {
    assert.throws(() => parse({...overloaded, transportByCode}), /invalid transport counts/);
  }
  for (const code of ['0', '1020', '1101', '1199', '1300', '1301', '1310', '1311', '1404',
    '1600', '1610', '1624', '1625', '1630', '1650', '1664', '01212', '9999']) {
    assert.throws(() => parse({...overloaded, transportByCode: {...overloaded.transportByCode, [code]: 0}}),
      /unexpected k6 transport error code/);
  }
  for (const total of [-1, 0.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parse({...overloaded, transportByCode: {...overloaded.transportByCode, 1212: total}}),
      /invalid k6 transport count/);
  }
});

test('WAL Send classifies ACKs, refusals and transport failures by their k6 code', () => {
  assert.equal(walSendOutcome({status: 201, error_code: 0}), 'accepted');
  for (const status of [429, 500, 503]) {
    assert.equal(walSendOutcome({status, error_code: 1000 + status}), status);
  }
  for (const code of [1010, 1050, 1100, 1200, 1201, 1202, 1210, 1211, 1212, 1213, 1220]) {
    assert.equal(walSendOutcome({status: 0, error_code: code, error: 'request failed'}), code);
  }
  for (const code of [1101, 1300, 1301, 1310, 1311, 1600, 1610, 1624, 1630, 1650, 1664]) {
    assert.equal(walSendOutcome({status: 0, error_code: code, error: 'request failed'}), 'unexpected', String(code));
  }
});

test('WAL Send accepts only known HTTP/1 connection-close texts for generic k6 errors', () => {
  for (const error of ['EOF', 'unexpected EOF', 'http: server closed idle connection',
    "http: can't write HTTP request on broken connection", 'net/http: HTTP/1.x transport connection broken: unexpected EOF',
    'net/http: Transport failed to read from server: EOF', 'Post "http://app:8080/send": EOF',
    'Post "http://app:8080/send": net/http: HTTP/1.x transport connection broken: unexpected EOF']) {
    assert.equal(walSendOutcome({status: 0, error_code: 1000, error}), 1000, error);
  }
  for (const error of ['context canceled', 'unsupported protocol scheme ""', 'TypeError: EOF', 'lookup app: no such host',
    'Post "http://app:8080/send": context canceled', 'net/http: HTTP/1.x transport connection broken: context canceled',
    'net/http: HTTP/1.x transport connection broken: malformed HTTP response']) {
    assert.equal(walSendOutcome({status: 0, error_code: 1000, error}), 'unexpected', error);
  }
});

test('WAL Send rejects missing responses, malformed failures and unexpected HTTP statuses', () => {
  for (const response of [undefined, null, {status: 0}, {status: 0, error: 'request failed'},
    {status: 0, error_code: 0, error: 'request failed'}, {status: 0, error_code: 1212},
    {status: 0, error_code: 1212, error: ''}, {status: 0, error_code: 1212, error: ' '},
    {status: 0, error_code: 1000, error: 'context canceled'}, {status: 0, error_code: 1020, error: 'invalid URL'},
    {status: 0, error_code: 1111, error: 'hostname is blocked'}, {status: 0, error_code: 9999, error: 'request failed'},
    {status: 0, error_code: 1234, error: 'request failed'}, {status: 0, error_code: 1502, error: 'request failed'},
    {status: 200}, {status: 404, error_code: 1404}, {status: 502, error_code: 1050, error: 'request timeout'},
    {status: 201, error_code: 9999}, {status: 503, error_code: 1212, error: 'connection refused'}]) {
    assert.equal(walSendOutcome(response), 'unexpected', JSON.stringify(response));
  }
});

test('zero ACKs can be valid overload and must report null latency quantiles', () => {
  const row = {attempted: 0, accepted: 0, acceptedInWindow: 0, iterations: 0, dropped: 75000, ackCount: 0,
    http429: 0, http500: 0, http503: 0, transportByCode: {}, unexpected: 0};
  const result = parseWalTraffic('WAL_CHECK_RESULT ' + JSON.stringify({...row, p50: null, p95: null, p99: null}), 75000);
  assert.equal(result.p95, null);
  assert.throws(() => parseWalTraffic('WAL_CHECK_RESULT ' + JSON.stringify(row), 75000), /unreadable ACK quantiles/);
});
